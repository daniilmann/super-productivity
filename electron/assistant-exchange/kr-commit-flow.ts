import { setTimeout as delay } from 'node:timers/promises';
import type { AssistantAttemptStatus } from '../../src/app/op-log/persistence/assistant-journal.types';
import type { KrPreparedDecision, RequestKrDocument } from './kr-document';
import { NS, sameRecord } from './kr-format';
import type { KrHostChannel } from './kr-host-channel';
import type { KrLine, KrLinks, KrWirePair, KrWriteScope } from './kr-host-protocol';
import { prepareKrPair, prepareKrPlan } from './kr-pair';
import type { KrAttestation, KrFact, KrReservation } from './kr-pair';
import { sameSnapshot } from './kr-records';
import type {
  AssistantMeasurementConsent,
  AssistantMeasurementRequest,
  AssistantMeasurementSnapshot,
} from './measurement-package';

export const CONFIRM_TIMEOUT_MS = 90_000;
export const CONFIRM_POLL_MS = 750;

export interface KrPrepared {
  readonly scope: KrWriteScope;
  readonly decision: KrPreparedDecision;
  readonly fact: KrFact;
  readonly reservation: KrReservation;
  readonly digest: string;
}

interface KrCommitPorts {
  line: KrLine;
  key: KrAttestation;
  host: KrHostChannel;
  document: RequestKrDocument;
  executorId: string;
  isLive: () => boolean;
  signal: AbortSignal;
  permits: (scope: KrWriteScope) => boolean;
  readSnapshot: (krRef: string) => Promise<AssistantMeasurementSnapshot | undefined>;
  appendDecision: (
    request: AssistantMeasurementRequest,
    prepared: KrPrepared,
  ) => Promise<void>;
}

type KrCommit = (
  request: AssistantMeasurementRequest,
  consent: AssistantMeasurementConsent,
  prepared: KrPrepared,
) => Promise<AssistantAttemptStatus | undefined>;

export const createKrCommitFlow = ({
  line,
  key,
  host,
  document,
  executorId,
  isLive,
  signal,
  permits,
  readSnapshot,
  appendDecision,
}: KrCommitPorts): KrCommit => {
  const waitForLinks = async (
    request: AssistantMeasurementRequest,
    { scope, decision: { offered: offeredLink, decision } }: KrPrepared,
  ): Promise<KrLinks | undefined> => {
    const deadline = performance.now() + CONFIRM_TIMEOUT_MS;
    const target = { krRef: request.krRef, snapshot: request.snapshot };
    while (permits(scope) && performance.now() < deadline) {
      const links = await host.request({
        operation: 'links',
        offered: offeredLink,
        decision,
        target,
        scope,
      });
      if (!permits(scope) || performance.now() >= deadline) return undefined;
      if (
        links &&
        links.offered.entityId === NS + offeredLink.key &&
        links.decision.entityId === NS + decision.key
      )
        return links;
      if (!sameSnapshot(request.snapshot, await readSnapshot(request.krRef)))
        return undefined;
      await delay(Math.min(CONFIRM_POLL_MS, deadline - performance.now()), undefined, {
        signal,
      });
    }
    return undefined;
  };

  const prepareBegin = async (
    request: AssistantMeasurementRequest,
    consent: AssistantMeasurementConsent,
    prepared: KrPrepared,
  ): Promise<{ plan: ReturnType<typeof prepareKrPlan>; links: KrLinks } | undefined> => {
    const { proposalId } = request;
    if (!permits(prepared.scope)) return undefined;
    await appendDecision(request, prepared);
    const current = await document({ operation: 'kr-read-proposal', proposalId });
    if (
      !isLive() ||
      !current ||
      !sameRecord(current.offered, prepared.decision.offered) ||
      !sameRecord(current.decision, prepared.decision.decision)
    )
      return undefined;

    const links = await waitForLinks(request, prepared);
    if (!links || !permits(prepared.scope)) return undefined;
    const plan = prepareKrPlan(
      line,
      executorId,
      request,
      consent,
      prepared.digest,
      links,
      prepared.reservation,
    );
    if (!sameSnapshot(request.snapshot, await readSnapshot(request.krRef)) || !isLive()) {
      return undefined;
    }
    return { plan, links };
  };

  return async (request, consent, prepared) => {
    const { attemptId } = request;
    const admission = await prepareBegin(request, consent, prepared).catch(
      () => undefined,
    );
    // This executor has not sent begin for this ID. The decision, if written,
    // stays in the journal and this attempt must not be sent again.
    if (!admission || !permits(prepared.scope)) return { state: 'failed', attemptId };
    const { plan, links } = admission;
    const begin = await host.request({
      operation: 'begin',
      plan,
      proofId: links.proofId,
    });
    if (!isLive() || begin?.attemptId !== attemptId) return undefined;
    if (begin.state !== 'begin') return begin;

    let pair: KrWirePair | undefined;
    try {
      pair = prepareKrPair(
        line,
        key,
        plan,
        links.schemaVersion,
        prepared.decision,
        prepared.fact,
      );
    } catch {
      return host.request({ operation: 'refuse', attemptId });
    }
    if (!pair || !permits(prepared.scope))
      return host.request({ operation: 'refuse', attemptId });
    return host.request({ operation: 'commit', attemptId, pair });
  };
};
