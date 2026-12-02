import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isSameAssistantScope } from './assistant-binding';
import type {
  AssistantDialogueRuntime,
  AssistantOfferOrigin,
  AssistantOfferedMeasurement,
} from './dialogue-api';
import { createKrCommitFlow } from './kr-commit-flow';
import type { KrPrepared } from './kr-commit-flow';
import { createKrTransfer, type ReadAssistantSource } from './dialogue-provenance';
import type { KrDocumentExit, KrOffer, RequestKrDocument } from './kr-document';
import { fitsRecord, isKrRef, jcs, readRecord, sameRecord, sha256 } from './kr-format';
import type { KrHostChannel } from './kr-host-channel';
import type { KrHostStatus, KrLine } from './kr-host-protocol';
import {
  exactOffered,
  offeredId,
  sameSnapshot,
  validApprovedDecision,
} from './kr-records';
import { canPrepareKrOutcome, prepareKrFact, reserveKrPair } from './kr-pair';
import type { KrAttestation, KrReservation } from './kr-pair';
import { readKrMeasurementReceipts } from './kr-recovery';
import type {
  AssistantMeasurementPorts,
  AssistantMeasurementReceipt,
  AssistantMeasurementSnapshot,
  AssistantRecoveredMeasurement,
} from './measurement-package';

interface RegisteredOffer {
  readonly offer: AssistantOfferedMeasurement;
  readonly exact: KrOffer;
}

interface RegisteringOffer {
  readonly origin: AssistantOfferOrigin;
  readonly offer: AssistantOfferedMeasurement;
}

interface Attempt {
  result: AssistantMeasurementReceipt;
  readonly reservation: KrReservation;
}

interface KrSession {
  readonly measurements: AssistantMeasurementPorts;
  recover: (krRef: string) => Promise<AssistantRecoveredMeasurement[] | undefined>;
  readonly registerOffered: AssistantDialogueRuntime['registerOffered'];
  readonly readSource: ReadAssistantSource;
  readonly transferRef: ReturnType<typeof createKrTransfer>['register'];
  exit(request: KrDocumentExit): unknown;
  close(): void;
}

export const createKrSession = (
  line: KrLine,
  key: KrAttestation | undefined,
  host: KrHostChannel,
  document: RequestKrDocument,
  isLive: () => boolean,
  signal: AbortSignal,
): KrSession => {
  const executorId = randomUUID();
  const measurementScope = {
    lineId: line.lineId,
    profileId: line.profileId,
    generation: line.generation,
  };
  const owners = new Map<string, RegisteringOffer>();
  const offered = new Map<string, RegisteredOffer>();
  const previews = new Map<string, KrPrepared>();
  const appending = new Map<string, KrPrepared>();
  const attempts = new Map<string, Attempt>();
  const recovering = new Set<string>();
  const transfer = createKrTransfer(isLive);
  let recovery: ReturnType<KrSession['recover']> | undefined;
  let execution: Promise<void> = Promise.resolve();

  const readSnapshot = (
    krRef: string,
  ): Promise<AssistantMeasurementSnapshot | undefined> =>
    isLive() && isKrRef(krRef)
      ? document({ operation: 'kr-read-measurement-snapshot', krRef })
      : Promise.resolve(undefined);

  const readSource: ReadAssistantSource = async (scope, ref) => {
    if (scope.profileId !== line.profileId || scope.generation !== line.generation)
      return undefined;
    const source = transfer.get(ref);
    const krSnapshot = await readSnapshot(source?.krRef ?? ref);
    if (
      !isLive() ||
      !krSnapshot ||
      (source && !sameSnapshot(source.snapshot, krSnapshot))
    )
      return undefined;
    const record = readRecord(krSnapshot.bytes);
    const statement = record?.['statement'];
    if (record?.['kind'] !== 'kr' || typeof statement !== 'string') {
      return undefined;
    }
    return source
      ? { kind: 'transfer', text: statement, parentRefs: [source.krRef], krSnapshot }
      : { kind: 'key-result', text: statement, parentRefs: [], krSnapshot };
  };

  const registerOffered: AssistantDialogueRuntime['registerOffered'] = async (
    offer,
    scope,
    origin,
  ) => {
    if (
      !isLive() ||
      !origin?.isCurrent() ||
      !isSameAssistantScope(scope, line) ||
      !isKrRef(offer.krRef)
    )
      return undefined;
    const proposalId = offeredId(line.lineId, offer);
    if (owners.has(proposalId)) return undefined;
    owners.set(proposalId, { origin, offer });
    try {
      const exact = await document({ operation: 'kr-register-offered', offer });
      if (
        !isLive() ||
        !origin.isCurrent() ||
        !exact ||
        exact.proposalId !== proposalId ||
        !exactOffered(line, proposalId, offer, exact.offered)
      )
        return undefined;
      offered.set(proposalId, { offer, exact });
      return proposalId;
    } finally {
      owners.delete(proposalId);
    }
  };

  const prepareMeasurement: NonNullable<
    AssistantMeasurementPorts['prepareMeasurement']
  > = async (request) => {
    const current = offered.get(request.proposalId);
    if (
      !isLive() ||
      !key ||
      !isSameAssistantScope(line, request.scope) ||
      current?.offer.krRef !== request.krRef
    )
      return undefined;
    const at = Date.now();
    const fact = prepareKrFact(request, at);
    if (!fact) return undefined;
    const decision = await document({
      operation: 'kr-prepare-decision',
      input: {
        proposalId: request.proposalId,
        status: 'approved',
        approvedValue: request.approvedValue,
        ver: request.attemptId,
        at,
        snapshot: request.snapshot,
      },
    });
    if (
      !isLive() ||
      !decision ||
      !validApprovedDecision(line, decision, current.exact, request, at)
    )
      return undefined;
    const reservation = reserveKrPair(fact);
    if (
      !canPrepareKrOutcome(line, key.signerId, request, decision, fact, reservation, at)
    )
      return undefined;
    const digest = sha256(
      jcs({
        snapshot: {
          bytes: request.snapshot.bytes,
          wipeBytes: request.snapshot.wipeBytes ?? null,
        },
        offered: decision.offered,
        decision: decision.decision,
        fact,
        reservation,
      }),
    );
    previews.set(request.attemptId, { decision, fact, reservation, digest });
    return digest;
  };

  const run =
    key &&
    createKrCommitFlow({
      line,
      key,
      host,
      document,
      executorId,
      isLive,
      signal,
      readSnapshot,
      appendDecision: async (proposalId, prepared) => {
        appending.set(proposalId, prepared);
        try {
          await document({
            operation: 'kr-append-decision',
            prepared: prepared.decision,
          });
        } finally {
          appending.delete(proposalId);
        }
      },
    });

  const reconcile = (
    attempt: Attempt,
    status?: KrHostStatus,
  ): AssistantMeasurementReceipt => {
    const { proposalId, attemptId } = attempt.result;
    if (status?.attemptId !== attemptId)
      return { proposalId, attemptId, status: 'unknown' };
    if (status.state !== 'committed')
      return { proposalId, attemptId, status: status.state };
    const exact = ([status.fact, status.outcome] as const).every((ref, index) => {
      const reserved =
        index === 0 ? attempt.reservation.fact : attempt.reservation.outcome;
      return (
        ref.opId === reserved.opId &&
        ref.entityId === reserved.entityId &&
        Number.isSafeInteger(ref.seq) &&
        ref.seq > 0
      );
    });
    return exact
      ? {
          proposalId,
          attemptId,
          status: 'committed',
          ...(status.confirmation?.state === 'saved' ? { saved: true } : {}),
          local: {
            fact: status.fact,
            outcome: status.outcome,
          },
        }
      : { proposalId, attemptId, status: 'unknown' };
  };

  const applyMeasurement: NonNullable<AssistantMeasurementPorts['applyMeasurement']> = (
    request,
    consent,
  ) => {
    const { attemptId, proposalId, scope, krRef, approvedValue } = request;
    const existing = attempts.get(attemptId);
    if (existing) return Promise.resolve(existing.result);
    const prepared = previews.get(attemptId);
    previews.delete(attemptId);
    const row = consent?.rows.find((item) => item.attemptId === attemptId);
    if (
      !prepared ||
      !run ||
      !consent ||
      !row ||
      row.preparedDigest !== prepared.digest ||
      row.proposalId !== proposalId ||
      row.krRef !== krRef ||
      row.approvedValue !== approvedValue ||
      !sameSnapshot(request.snapshot, prepared.decision.snapshot) ||
      !isLive() ||
      !isSameAssistantScope(line, scope)
    )
      return Promise.resolve(undefined);

    const attempt: Attempt = {
      result: { proposalId, attemptId, status: 'pending' },
      reservation: prepared.reservation,
    };
    attempts.set(attemptId, attempt);
    execution = execution.then(async () => {
      if (!isLive()) return;
      try {
        attempt.result = reconcile(attempt, await run(request, consent, prepared));
      } catch {
        attempt.result = reconcile(attempt);
      }
      // A late host reply can still commit. Do not start the next row until the
      // original attempt has a durable result, or the whole session is revoked.
      while (isLive() && attempt.result.status === 'unknown') {
        try {
          await delay(750, undefined, { signal });
          const status = await host.request({ operation: 'status', attemptId });
          attempt.result = reconcile(attempt, status);
        } catch {
          if (!isLive() || signal.aborted) return;
        }
      }
    });
    return Promise.resolve(attempt.result);
  };

  const readMeasurementAttempt: NonNullable<
    AssistantMeasurementPorts['readMeasurementAttempt']
  > = async (scope, attemptId) => {
    const attempt = attempts.get(attemptId);
    if (!isLive() || !attempt || !isSameAssistantScope(line, scope)) return undefined;
    if (attempt.result.status === 'unknown' || attempt.result.status === 'committed') {
      const status = await host.request({ operation: 'status', attemptId });
      if (!isLive()) return undefined;
      attempt.result = reconcile(attempt, status);
    }
    return attempt.result;
  };

  const releaseMeasurement = (attemptId: string): void => {
    previews.delete(attemptId);
  };
  const measurements: AssistantMeasurementPorts = {
    readMeasurementSnapshot: (scope, krRef) =>
      isSameAssistantScope(line, scope)
        ? readSnapshot(krRef)
        : Promise.resolve(undefined),
    validateMeasurementChoice: async (scope, proposalId, approvedValue) =>
      isLive() &&
      offered.has(proposalId) &&
      isSameAssistantScope(line, scope) &&
      (await document({
        operation: 'kr-can-prepare-approval',
        proposalId,
        approvedValue,
      })) === true,
    prepareMeasurement,
    releaseMeasurement,
    applyMeasurement,
    readMeasurementAttempt,
  };

  const exit = ({ operation, args }: KrDocumentExit): unknown => {
    if (!isLive() || !isSameAssistantScope(measurementScope, args[0])) return undefined;
    switch (operation) {
      case 'readOwnerTurn': {
        const [, turnId, krRef] = args;
        const entry = [...owners.values()].find(
          (item) => item.offer.turnId === turnId && item.offer.krRef === krRef,
        );
        return entry?.origin.isCurrent()
          ? { text: entry.origin.text, bytes: entry.origin.snapshot.bytes }
          : undefined;
      }
      case 'readMeasurementSnapshot':
        return typeof args[1] === 'string' && isKrRef(args[1])
          ? host.request({ operation: 'snapshot', krRef: args[1] })
          : undefined;
      case 'readJournal':
        return owners.has(args[1]) || offered.has(args[1]) || recovering.has(args[1])
          ? host.request({ operation: 'journal', proposalId: args[1] })
          : undefined;
      case 'appendJournal': {
        const append = args[1];
        if (append.kind === 'offered') {
          const pending = owners.get(append.proposalId);
          if (
            !pending?.origin.isCurrent() ||
            !sameSnapshot(pending.origin.snapshot, append.snapshot) ||
            !exactOffered(line, append.proposalId, pending.offer, append.offered)
          )
            return false;
          return host.request({
            operation: 'append',
            append: {
              insert: append.offered,
              parents: [],
              target: { krRef: pending.offer.krRef, snapshot: append.snapshot },
            },
          });
        }
        const prepared = appending.get(append.proposalId)?.decision;
        const current = offered.get(append.proposalId);
        if (
          !prepared?.snapshot ||
          !current ||
          !sameSnapshot(prepared.snapshot, append.snapshot) ||
          !sameRecord(prepared.offered, append.offered) ||
          !sameRecord(prepared.decision, append.decision) ||
          !sameRecord(prepared.previousDecision, append.previousDecision) ||
          !fitsRecord(append.decision.value)
        )
          return false;
        return host.request({
          operation: 'append',
          append: {
            insert: prepared.decision,
            parents: prepared.previousDecision
              ? [prepared.offered, prepared.previousDecision]
              : [prepared.offered],
            target: { krRef: current.offer.krRef, snapshot: prepared.snapshot },
          },
        });
      }
    }
  };

  return {
    measurements,
    recover: (krRef) =>
      (recovery ??= readKrMeasurementReceipts(
        krRef,
        host,
        document,
        recovering,
        isLive,
      ).finally(() => {
        recovery = undefined;
      })),
    registerOffered,
    readSource,
    transferRef: transfer.register,
    exit,
    close: (): void => {
      owners.clear();
      previews.clear();
      appending.clear();
      offered.clear();
      attempts.clear();
      recovering.clear();
      transfer.clear();
      host.close();
    },
  };
};
