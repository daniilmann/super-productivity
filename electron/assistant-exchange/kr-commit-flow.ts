import { setTimeout as delay } from 'node:timers/promises';
import type { AssistantAttemptStatus } from '../../src/app/op-log/persistence/assistant-journal.types';
import type { KrPreparedDecision, RequestKrDocument } from './kr-document';
import { NS, sameRecord } from './kr-format';
import type { KrHostChannel } from './kr-host-channel';
import type { KrLine, KrLinks, KrWirePair } from './kr-host-protocol';
import { prepareKrPair, prepareKrPlan } from './kr-pair';
import type { KrAttestation, KrFact, KrReservation } from './kr-pair';
import { sameSnapshot } from './kr-records';
import type {
  AssistantMeasurementConsent,
  AssistantMeasurementRequest,
  AssistantMeasurementSnapshot,
} from './measurement-package';

const CONFIRM_TIMEOUT_MS = 90_000;
const CONFIRM_POLL_MS = 750;

export interface KrPrepared {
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
  readSnapshot: (krRef: string) => Promise<AssistantMeasurementSnapshot | undefined>;
  appendDecision: (proposalId: string, prepared: KrPrepared) => Promise<void>;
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
  readSnapshot,
  appendDecision,
}: KrCommitPorts): KrCommit => {
  const waitForLinks = async (
    request: AssistantMeasurementRequest,
    { offered: offeredLink, decision }: KrPreparedDecision,
  ): Promise<KrLinks | undefined> => {
    const deadline = performance.now() + CONFIRM_TIMEOUT_MS;
    const target = { krRef: request.krRef, snapshot: request.snapshot };
    while (isLive() && performance.now() < deadline) {
      const links = await host.request({
        operation: 'links',
        offered: offeredLink,
        decision,
        target,
      });
      if (
        links &&
        isLive() &&
        links.offered.entityId === NS + offeredLink.key &&
        links.decision.entityId === NS + decision.key
      )
        return links;
      if (!sameSnapshot(request.snapshot, await readSnapshot(request.krRef)))
        return undefined;
      await delay(CONFIRM_POLL_MS, undefined, { signal });
    }
    return undefined;
  };

  return async (
    request: AssistantMeasurementRequest,
    consent: AssistantMeasurementConsent,
    prepared: KrPrepared,
  ): Promise<AssistantAttemptStatus | undefined> => {
    const { attemptId, proposalId } = request;
    await appendDecision(proposalId, prepared);
    const current = await document({ operation: 'kr-read-proposal', proposalId });
    if (
      !isLive() ||
      !current ||
      !sameRecord(current.offered, prepared.decision.offered) ||
      !sameRecord(current.decision, prepared.decision.decision)
    )
      return { state: 'failed', attemptId };

    const links = await waitForLinks(request, prepared.decision);
    if (!links || !isLive()) return undefined;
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
      return { state: 'failed', attemptId };
    }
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
    if (!pair || !isLive()) return host.request({ operation: 'refuse', attemptId });
    return host.request({ operation: 'commit', attemptId, pair });
  };
};
