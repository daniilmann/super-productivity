import type { AssistantAttemptStatus } from '../../src/app/op-log/persistence/assistant-journal.types';
import type { KrDecisionReceipt } from './kr-decision';
import type { KrProposal, KrRecord, RequestKrDocument } from './kr-document';
import { isKrRef, isUuid, isRecord, readRecord, sameRecord } from './kr-format';
import type { KrHostChannel } from './kr-host-channel';
import type { KrRecoveryAttempt } from './kr-host-protocol';
import { readVerifiedJournal, type VerifiedJournal } from './kr-recovery-evidence';
import { sameSnapshot } from './kr-records';
import type {
  AssistantMeasurementRecovery,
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
  review: AssistantVerifiedMeasurement['review'],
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
  readonly rows: RecoveredDecision[];
  readonly complete: boolean;
}

const readRecoveryProposals = async (
  proposalIds: readonly string[],
  krRef: string,
  snapshot: AssistantMeasurementSnapshot,
  document: RequestKrDocument,
  allowJournal: Set<string>,
  isLive: () => boolean,
): Promise<RecoveryCandidates> => {
  const attempts: KrRecoveryAttempt[] = [];
  const rows: RecoveredDecision[] = [];
  const details = new Map<string, RecoveryDetail>();
  let complete = true;
  for (const proposalId of proposalIds) {
    if (!isLive()) break;
    const proposal = isUuid(proposalId)
      ? await readProposal(proposalId, document, allowJournal)
      : undefined;
    const offer = proposal && readRecord(proposal.offered.value);
    const record = proposal?.decision && readRecord(proposal.decision.value);
    const status = record?.['status'];
    if (!proposal || offer?.['krRef'] !== krRef) {
      complete = false;
    } else if (status === 'approved' && proposal.decision && record) {
      const detail = recoveryDetail(offer, record);
      if (!detail || details.has(detail.attemptId)) {
        complete = false;
      } else {
        const { attemptId, decidedAt, proposedValue } = detail;
        attempts.push({
          proposalId,
          attemptId,
          offered: proposal.offered,
          decision: proposal.decision,
        });
        details.set(attemptId, { decidedAt, proposedValue });
      }
    } else if (!proposal.decision || status === 'rejected' || status === 'deferred') {
      const row = recoveredRow(
        proposalId,
        krRef,
        offer,
        status === 'rejected' || status === 'deferred' ? status : undefined,
      );
      if (row) rows.push({ exact: proposal, row, snapshot });
      else complete = false;
    } else {
      complete = false;
    }
  }
  return { attempts, details, rows, complete };
};

const readProposal = async (
  proposalId: string,
  document: RequestKrDocument,
  allowJournal: Set<string>,
): Promise<KrProposal | undefined> => {
  allowJournal.add(proposalId);
  try {
    const proposal = await document({ operation: 'kr-read-proposal', proposalId });
    return proposal?.proposalId === proposalId ? proposal : undefined;
  } catch {
    return undefined;
  } finally {
    allowJournal.delete(proposalId);
  }
};

const recoverDecisionReceipt = async (
  { exact, row, snapshot }: RecoveredDecision,
  host: KrHostChannel,
  receipts: Map<string, KrDecisionReceipt>,
): Promise<KrDecisionReceipt | undefined> => {
  const { proposalId, offered, decision } = exact;
  const action = row.review;
  if (!decision || (action !== 'rejected' && action !== 'deferred')) return undefined;
  const body = readRecord(decision.value);
  const ver = body?.['ver'];
  if (!isUuid(ver) || ver[14] !== '7') return undefined;
  const retained = receipts.get(proposalId);
  if (
    retained &&
    sameRecord(retained.expected.offered, offered) &&
    sameRecord(retained.expected.decision, decision) &&
    retained.expected.target.snapshot.wipeBytes === snapshot.wipeBytes
  )
    return retained;

  const previousVer = body?.['previousDecisionVer'];
  let previousDecision: KrRecord | undefined;
  if (previousVer !== undefined) {
    const journal = await host.request({ operation: 'journal', proposalId });
    previousDecision = journal?.at(-2);
    if (
      journal?.[0]?.key !== offered.key ||
      !sameRecord(journal[0], offered) ||
      !sameRecord(journal.at(-1), decision) ||
      !previousDecision ||
      readRecord(previousDecision.value)?.['ver'] !== previousVer
    )
      return undefined;
  }

  return {
    expected: {
      proposalId,
      target: { krRef: row.krRef, snapshot },
      offered,
      decision,
      previousDecision,
    },
    result: 'unknown',
    action,
  };
};

interface DecisionRecoveryContext {
  host: KrHostChannel;
  receipts: Map<string, KrDecisionReceipt>;
  observe: () => Promise<VerifiedJournal | undefined>;
  isLive: () => boolean;
}

const verifyRecordedDecision = async (
  candidate: RecoveredDecision,
  { host, receipts, observe, isLive }: DecisionRecoveryContext,
): Promise<{ row?: RecoveredDecision; complete: boolean }> => {
  const { exact, row } = candidate;
  const { proposalId, decision, offered } = exact;
  if (!decision) return { complete: false };
  const existing = receipts.get(proposalId);
  const proof = await recoverDecisionReceipt(candidate, host, receipts).catch(
    () => undefined,
  );
  const version = readRecord(decision.value)?.['ver'];
  const legacy = isUuid(version) && version[14] === '4';
  if (!isLive()) return { complete: false };
  if (proof?.result === 'unknown') {
    const result = await host
      .request({ operation: 'readDecision', expected: proof.expected })
      .catch(() => undefined);
    if (result === proof.action) proof.result = result;
  }
  const local = proof?.result === row.review;
  const journal = !local || row.review === 'deferred' ? await observe() : undefined;
  if (!isLive()) return { complete: false };
  const stock =
    journal?.onStock(offered) &&
    (legacy
      ? journal.onStock(decision)
      : !!proof && isUuid(version) && journal.onStock(decision, version));
  if (proof && receipts.get(proposalId) === existing) {
    if (stock) proof.result = proof.action;
    receipts.set(proposalId, proof);
  }

  const confirmed = local || stock;
  if (!confirmed)
    return {
      complete: false,
      ...(proof && { row: { ...candidate, row: { ...row, review: 'unknown' } } }),
    };
  if (row.review === 'deferred' && !journal?.canOpen(exact))
    return {
      complete: !!journal,
      row: { ...candidate, row: { ...row, reconsiderBlocked: true } },
    };
  return { complete: true, row: candidate };
};

const verifyDecisionRows = async (
  candidates: RecoveryCandidates,
  krRef: string,
  snapshot: AssistantMeasurementSnapshot,
  host: KrHostChannel,
  receipts: Map<string, KrDecisionReceipt>,
  isLive: () => boolean,
): Promise<{ decisions: RecoveredDecision[]; complete: boolean }> => {
  const { rows, attempts } = candidates;
  const seen = new Set(attempts.map(({ proposalId }) => proposalId));
  const decisions: RecoveredDecision[] = [];
  let complete = true;
  let observed: ReturnType<typeof readVerifiedJournal> | undefined;
  const observe = (): Promise<VerifiedJournal | undefined> =>
    (observed ??= readVerifiedJournal(snapshot, host).catch(() => undefined));
  for (const candidate of rows) {
    const { exact } = candidate;
    const { proposalId, decision } = exact;
    const retained = receipts.get(proposalId);
    if (
      retained?.result === 'unknown' &&
      !sameRecord(retained.expected.decision, decision)
    ) {
      // A projection may temporarily lag a submitted decision or omit it after repair.
      continue;
    }
    seen.add(proposalId);
    if (!decision) {
      const journal = await observe();
      if (!journal) complete = false;
      else if (journal.canOpen(exact)) decisions.push(candidate);
      continue;
    }
    const result = await verifyRecordedDecision(candidate, {
      host,
      receipts,
      observe,
      isLive,
    });
    if (result.row) decisions.push(result.row);
    complete &&= result.complete;
  }
  for (const { expected, result } of receipts.values()) {
    const { proposalId, target, offered, decision } = expected;
    if (
      seen.has(proposalId) ||
      target.krRef !== krRef ||
      target.snapshot.wipeBytes !== snapshot.wipeBytes
    )
      continue;
    const offer = readRecord(offered.value);
    const row = offer && recoveredRow(proposalId, krRef, offer, result);
    if (row)
      decisions.push({
        exact: { proposalId, offered, decision },
        row: { ...row, reconsiderBlocked: true },
        snapshot: target.snapshot,
      });
    complete = false;
  }
  return { decisions, complete };
};

type Recovery = Omit<AssistantMeasurementRecovery, 'decisions'> & {
  decisions: RecoveredDecision[];
};

export const readKrMeasurementRecovery = async (
  krRef: string,
  host: KrHostChannel,
  document: RequestKrDocument,
  allowJournal: Set<string>,
  isLive: () => boolean,
  decisionReceipts: Map<string, KrDecisionReceipt>,
): Promise<Recovery | undefined> => {
  if (!isLive() || !isKrRef(krRef)) return undefined;
  const partial: Recovery = { completeness: 'partial', receipts: [], decisions: [] };
  const candidates = await host.request({ operation: 'recoveryCandidates', krRef });
  const snapshot = await document({ operation: 'kr-read-measurement-snapshot', krRef });
  if (!snapshot || !isLive()) return partial;
  const proposals = await readRecoveryProposals(
    candidates?.proposalIds ?? [],
    krRef,
    snapshot,
    document,
    allowJournal,
    isLive,
  );
  if (!isLive()) return undefined;
  const results =
    candidates &&
    (await host
      .request<'recover'>({
        operation: 'recover',
        id: candidates.id,
        target: { krRef, snapshot },
        attempts: proposals.attempts,
      })
      .catch(() => undefined));
  const byId = new Map<string, AssistantAttemptStatus>(
    results?.map((result) => [result.attemptId, result] as const),
  );
  for (const { proposalId, attemptId } of proposals.attempts) {
    const result = byId.get(attemptId);
    const detail = proposals.details.get(attemptId);
    if (!detail) continue;
    partial.receipts.push({
      ...detail,
      proposalId,
      attemptId,
      status: result?.state ?? 'unknown',
      ...(result?.state === 'committed' && {
        local: { fact: result.fact, outcome: result.outcome },
      }),
    });
  }
  const { decisions, complete } = await verifyDecisionRows(
    proposals,
    krRef,
    snapshot,
    host,
    decisionReceipts,
    isLive,
  );
  if (!isLive()) return undefined;
  const latest = await document({ operation: 'kr-read-measurement-snapshot', krRef });
  if (!isLive()) return undefined;
  const exact = sameSnapshot(snapshot, latest);
  return {
    completeness:
      exact &&
      results &&
      results.length === proposals.attempts.length &&
      proposals.attempts.every(({ attemptId }) => byId.has(attemptId)) &&
      proposals.complete &&
      complete
        ? 'complete'
        : 'partial',
    receipts: partial.receipts,
    decisions: exact ? decisions : [],
  };
};
