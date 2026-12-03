import { randomUUID } from 'node:crypto';
import { isSameAssistantScope } from './assistant-binding';
import type {
  AssistantDialogueRuntime,
  AssistantOfferOrigin,
  AssistantOfferedMeasurement,
} from './dialogue-api';
import { createKrAttemptQueue } from './kr-attempt-queue';
import { createKrCommitFlow } from './kr-commit-flow';
import type { KrPrepared } from './kr-commit-flow';
import { createKrTransfer, type ReadAssistantSource } from './dialogue-provenance';
import type { KrDecisionInput, KrDocumentExit, RequestKrDocument } from './kr-document';
import { isKrRef, jcs, readRecord, sha256 } from './kr-format';
import type { KrHostChannel } from './kr-host-channel';
import type { KrLine } from './kr-host-protocol';
import {
  exactOffered,
  offeredId,
  sameSnapshot,
  validPreparedDecision,
} from './kr-records';
import { canPrepareKrOutcome, prepareKrFact, reserveKrPair } from './kr-pair';
import type { KrAttestation } from './kr-pair';
import { readKrMeasurementRecovery } from './kr-recovery';
import { createKrDecisionJournal, type RegisteredOffer } from './kr-decision';
import type {
  AssistantMeasurementPorts,
  AssistantMeasurementSnapshot,
  AssistantMeasurementRecovery,
} from './measurement-package';

interface RegisteringOffer {
  readonly origin: AssistantOfferOrigin;
  readonly offer: AssistantOfferedMeasurement;
}

interface KrSession {
  readonly measurements: AssistantMeasurementPorts;
  recover: (krRef: string) => Promise<AssistantMeasurementRecovery | undefined>;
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
  const attempts = createKrAttemptQueue(host, isLive, signal);
  const recovering = new Set<string>();
  const transfer = createKrTransfer(isLive);
  let recovery: ReturnType<KrSession['recover']> | undefined;

  const readSnapshot = (
    krRef: string,
  ): Promise<AssistantMeasurementSnapshot | undefined> =>
    isLive() && isKrRef(krRef)
      ? document({ operation: 'kr-read-measurement-snapshot', krRef })
      : Promise.resolve(undefined);

  const decisionJournal = createKrDecisionJournal(
    line,
    host,
    document,
    readSnapshot,
    offered,
  );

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
      if (!offered.has(proposalId)) {
        offered.set(proposalId, { krRef: offer.krRef, exact, snapshot: origin.snapshot });
      }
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
      current?.krRef !== request.krRef ||
      (current.exact.decision &&
        current.snapshot.wipeBytes !== request.snapshot.wipeBytes)
    )
      return undefined;
    const at = Date.now();
    const fact = prepareKrFact(request, at);
    if (!fact) return undefined;
    const input: KrDecisionInput = {
      proposalId: request.proposalId,
      status: 'approved',
      approvedValue: request.approvedValue,
      ver: request.attemptId,
      at,
      snapshot: request.snapshot,
    };
    const decision = await document({ operation: 'kr-prepare-decision', input });
    if (
      !isLive() ||
      !decision ||
      offered.get(input.proposalId) !== current ||
      !validPreparedDecision(line, decision, current.exact, input)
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
      appendDecision: async (request, prepared) => {
        await decisionJournal.append(
          prepared.decision,
          {
            krRef: request.krRef,
            snapshot: request.snapshot,
          },
          isLive,
        );
      },
    });

  const applyMeasurement: NonNullable<AssistantMeasurementPorts['applyMeasurement']> = (
    request,
    consent,
  ) => {
    const { attemptId, proposalId, scope, krRef, approvedValue } = request;
    const existing = attempts.get(attemptId);
    if (existing) return Promise.resolve(existing);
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

    return Promise.resolve(
      attempts.enqueue(proposalId, attemptId, prepared.reservation, () =>
        run(request, consent, prepared),
      ),
    );
  };

  const readMeasurementAttempt: NonNullable<
    AssistantMeasurementPorts['readMeasurementAttempt']
  > = (scope, attemptId) =>
    isSameAssistantScope(line, scope)
      ? attempts.read(attemptId)
      : Promise.resolve(undefined);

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
    ...(key && {
      reviewMeasurement: (scope, proposalId, action, isCurrent) =>
        attempts.runInOrder(() =>
          isSameAssistantScope(line, scope) && isLive() && isCurrent()
            ? decisionJournal.review(proposalId, action, () => isLive() && isCurrent())
            : Promise.resolve(undefined),
        ),
    }),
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
        return decisionJournal.write(append);
      }
    }
  };

  return {
    measurements,
    recover: (krRef) =>
      (recovery ??= readKrMeasurementRecovery(krRef, host, document, recovering, isLive)
        .then((result) => {
          if (!result || !isLive()) return undefined;
          for (const { exact, row, snapshot } of result.decisions) {
            if (!offered.has(row.proposalId)) {
              offered.set(row.proposalId, { krRef, exact, snapshot });
            }
          }
          return {
            receipts: result.receipts,
            decisions: result.decisions.map(({ row }) => row),
          };
        })
        .finally(() => {
          recovery = undefined;
        })),
    registerOffered,
    readSource,
    transferRef: transfer.register,
    exit,
    close: (): void => {
      owners.clear();
      previews.clear();
      offered.clear();
      attempts.clear();
      recovering.clear();
      transfer.clear();
      host.close();
    },
  };
};
