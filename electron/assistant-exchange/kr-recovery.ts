import type { KrProposal, RequestKrDocument } from './kr-document';
import { DECISION, WIPE_KEY, isKrRef, isUuid, isRecord, readRecord } from './kr-format';
import type { KrHostChannel } from './kr-host-channel';
import type { KrRecoveryAttempt } from './kr-host-protocol';
import { sameSnapshot } from './kr-records';
import type {
  AssistantMeasurementSnapshot,
  AssistantRecoveredMeasurement,
  AssistantVerifiedMeasurement,
} from './measurement-model';

interface RecoveredDecision {
  readonly exact: KrProposal;
  readonly row: AssistantVerifiedMeasurement;
  readonly snapshot: AssistantMeasurementSnapshot;
}

const recoveredRow = (
  proposalId: string,
  krRef: string,
  offer: Record<string, unknown>,
  review: 'rejected' | 'deferred' | undefined,
): AssistantVerifiedMeasurement | undefined => {
  const { turnId, quoteRef, value } = offer;
  if (
    !isUuid(turnId) ||
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !isRecord(quoteRef)
  )
    return undefined;
  const { start, end } = quoteRef;
  return typeof start === 'number' &&
    Number.isSafeInteger(start) &&
    typeof end === 'number' &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    end > start
    ? {
        proposalId,
        krRef,
        turnId,
        quoteRef: { start, end },
        value,
        review,
        recovered: true,
      }
    : undefined;
};

// A local projection can omit a successor after repair. Check the immutable
// next slot against the existing authenticated history before reopening it.
const confirmOpenRows = async (
  rows: readonly RecoveredDecision[],
  snapshot: AssistantMeasurementSnapshot,
  host: KrHostChannel,
): Promise<RecoveredDecision[] | undefined> => {
  const observation = await host.request({ operation: 'observe' });
  if (!observation) return undefined;
  const wire = new Map<string, string>();
  const touched = new Set<string>();
  const apply = (key: string, value: string | undefined): void => {
    touched.add(key);
    if (key === WIPE_KEY) wire.clear();
    if (value === undefined) wire.delete(key);
    else wire.set(key, value);
  };
  for (const operation of observation.readback.operations) {
    if (operation.kind === 'initial-import') {
      for (const { key, bytes } of operation.values) apply(key, bytes);
    } else {
      for (const change of operation.changes) {
        if (change.kind === 'put') apply(change.value.key, change.value.bytes);
        else apply(change.key, undefined);
      }
    }
  }
  const current = new Map(observation.current.map(({ key, bytes }) => [key, bytes]));
  if (
    current.get(WIPE_KEY) !== snapshot.wipeBytes ||
    wire.get(WIPE_KEY) !== snapshot.wipeBytes ||
    (await host.request({
      operation: 'checkObservation',
      observationId: observation.observationId,
    })) !== true
  )
    return undefined;
  return rows.filter(({ exact: { proposalId, offered, decision } }) => {
    const next = decision ? readRecord(decision.value)?.['ver'] : proposalId;
    if (!isUuid(next)) return false;
    const slot = DECISION + next;
    return (
      !touched.has(slot) &&
      !current.has(slot) &&
      // A flushed local parent may still be awaiting upload. If the stock
      // history has seen its key, the current wire bytes must agree.
      [offered, ...(decision ? [decision] : [])].every(
        ({ key, value }) =>
          current.get(key) === value && (!touched.has(key) || wire.get(key) === value),
      )
    );
  });
};

type RecoveryDetail = Pick<AssistantRecoveredMeasurement, 'decidedAt' | 'proposedValue'>;

const recoveryDetail = (
  offer: Record<string, unknown>,
  decision: Record<string, unknown>,
): (RecoveryDetail & { attemptId: string }) | undefined => {
  const { ver: attemptId, at: decidedAt } = decision;
  const { value: proposedValue } = offer;
  if (
    !isUuid(attemptId) ||
    typeof decidedAt !== 'number' ||
    !Number.isSafeInteger(decidedAt) ||
    Math.abs(decidedAt) > 8.64e15 ||
    typeof proposedValue !== 'number' ||
    !Number.isFinite(proposedValue)
  )
    return undefined;
  return { attemptId, decidedAt, proposedValue };
};

interface RecoveryCandidates {
  readonly attempts: KrRecoveryAttempt[];
  readonly details: Map<string, RecoveryDetail>;
  readonly decisions: RecoveredDecision[];
  readonly open: RecoveredDecision[];
}

const readRecoveryProposals = async (
  proposalIds: readonly string[],
  krRef: string,
  snapshot: AssistantMeasurementSnapshot,
  document: RequestKrDocument,
  allowJournal: Set<string>,
  isLive: () => boolean,
): Promise<RecoveryCandidates | undefined> => {
  const attempts: KrRecoveryAttempt[] = [];
  const decisions: RecoveredDecision[] = [];
  const open: RecoveredDecision[] = [];
  const details = new Map<string, RecoveryDetail>();
  for (const proposalId of proposalIds) {
    if (!isUuid(proposalId) || !isLive()) return undefined;
    allowJournal.add(proposalId);
    const proposal = await document({
      operation: 'kr-read-proposal',
      proposalId,
    }).finally(() => allowJournal.delete(proposalId));
    if (!proposal || proposal.proposalId !== proposalId) return undefined;
    const { offered, decision } = proposal;
    const offer = readRecord(offered.value);
    if (offer?.['krRef'] !== krRef) return undefined;
    const record = decision && readRecord(decision.value);
    const status = record?.['status'];
    if (!decision || status === 'rejected' || status === 'deferred') {
      const review = status === 'rejected' || status === 'deferred' ? status : undefined;
      const row = recoveredRow(proposalId, krRef, offer, review);
      if (!row) return undefined;
      (review === 'rejected' ? decisions : open).push({ exact: proposal, row, snapshot });
      continue;
    }
    if (!record || status !== 'approved') return undefined;
    const detail = recoveryDetail(offer, record);
    if (!detail || details.has(detail.attemptId)) return undefined;
    const { attemptId, decidedAt, proposedValue } = detail;
    attempts.push({ proposalId, attemptId, offered, decision });
    details.set(attemptId, { decidedAt, proposedValue });
  }
  return { attempts, details, decisions, open };
};

export const readKrMeasurementRecovery = async (
  krRef: string,
  host: KrHostChannel,
  document: RequestKrDocument,
  allowJournal: Set<string>,
  isLive: () => boolean,
): Promise<
  | {
      receipts: AssistantRecoveredMeasurement[];
      decisions: RecoveredDecision[];
    }
  | undefined
> => {
  if (!isLive() || !isKrRef(krRef)) return undefined;
  const candidates = await host.request({ operation: 'recoveryCandidates', krRef });
  if (!candidates || !isLive()) return undefined;
  const snapshot = await document({ operation: 'kr-read-measurement-snapshot', krRef });
  if (!snapshot || !isLive()) return undefined;
  const proposals = await readRecoveryProposals(
    candidates.proposalIds,
    krRef,
    snapshot,
    document,
    allowJournal,
    isLive,
  );
  if (!proposals || !isLive()) return undefined;
  const { attempts, details, decisions, open } = proposals;
  const results = await host.request({
    operation: 'recover',
    id: candidates.id,
    target: { krRef, snapshot },
    attempts,
  });
  if (!results || !isLive() || results.length !== attempts.length) return undefined;
  const byId = new Map(results.map((result) => [result.attemptId, result]));
  const receipts: AssistantRecoveredMeasurement[] = [];
  for (const { proposalId, attemptId } of attempts) {
    const result = byId.get(attemptId);
    const detail = details.get(attemptId);
    if (!result || !detail) return undefined;
    receipts.push({
      ...detail,
      proposalId,
      attemptId,
      status: result.state,
      ...(result.state === 'committed' && {
        local: { fact: result.fact, outcome: result.outcome },
      }),
    });
  }
  if (open.length) {
    const confirmed = await confirmOpenRows(open, snapshot, host).catch(() => undefined);
    if (!isLive() || (!confirmed && !receipts.length && !decisions.length))
      return undefined;
    decisions.push(...(confirmed ?? []));
  }
  if (
    decisions.length &&
    (!sameSnapshot(
      snapshot,
      await document({ operation: 'kr-read-measurement-snapshot', krRef }),
    ) ||
      !isLive())
  )
    return undefined;
  return { receipts, decisions };
};
