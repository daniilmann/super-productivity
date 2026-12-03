import { randomUUID } from 'node:crypto';
import type { KrPreparedDecision, KrProposal, RequestKrDocument } from './kr-document';
import { fitsRecord, sameRecord } from './kr-format';
import type { KrHostChannel } from './kr-host-channel';
import type { KrLine, KrTarget } from './kr-host-protocol';
import { sameSnapshot, validPreparedDecision } from './kr-records';
import type {
  AssistantMeasurementReview,
  AssistantMeasurementSnapshot,
  AssistantReviewAction,
} from './measurement-model';

export interface RegisteredOffer {
  readonly krRef: string;
  readonly exact: KrProposal;
  readonly snapshot: AssistantMeasurementSnapshot;
}

type ReadSnapshot = (krRef: string) => Promise<AssistantMeasurementSnapshot | undefined>;
type IsCurrent = () => boolean;

interface PendingDecision {
  readonly prepared: KrPreparedDecision;
  readonly target: KrTarget;
  readonly isCurrent: IsCurrent;
  sent: boolean;
}

interface KrDecisionJournal {
  append(
    prepared: KrPreparedDecision,
    target: KrTarget,
    isCurrent: IsCurrent,
  ): Promise<boolean>;
  write(request: KrPreparedDecision): Promise<boolean | undefined> | false;
  review(
    proposalId: string,
    action: AssistantReviewAction,
    isCurrent: IsCurrent,
  ): Promise<AssistantMeasurementReview | undefined>;
}

export const createKrDecisionJournal = (
  line: KrLine,
  host: KrHostChannel,
  document: RequestKrDocument,
  readSnapshot: ReadSnapshot,
  offers: Map<string, RegisteredOffer>,
): KrDecisionJournal => {
  const pending = new Map<string, PendingDecision>();

  const append = async (
    prepared: KrPreparedDecision,
    target: KrTarget,
    isCurrent: IsCurrent,
  ): Promise<boolean> => {
    const { proposalId } = prepared;
    if (!isCurrent() || pending.has(proposalId)) return false;
    const entry = { prepared, target, isCurrent, sent: false };
    pending.set(proposalId, entry);
    try {
      await document({ operation: 'kr-append-decision', prepared });
    } catch {
      // The write may have completed. Both callers resolve it by exact readback.
    } finally {
      pending.delete(proposalId);
    }
    return entry.sent;
  };

  const write = (request: KrPreparedDecision): Promise<boolean | undefined> | false => {
    const authorised = pending.get(request.proposalId);
    if (!authorised?.isCurrent() || authorised.sent) return false;
    const { prepared, target } = authorised;
    if (
      !sameRecord(prepared.offered, request.offered) ||
      !sameRecord(prepared.decision, request.decision) ||
      !sameRecord(prepared.previousDecision, request.previousDecision) ||
      (prepared.snapshot
        ? !sameSnapshot(prepared.snapshot, request.snapshot)
        : request.snapshot !== undefined) ||
      !fitsRecord(request.decision.value)
    )
      return false;
    authorised.sent = true;
    return host.request({
      operation: 'append',
      append: {
        insert: prepared.decision,
        parents: prepared.previousDecision
          ? [prepared.offered, prepared.previousDecision]
          : [prepared.offered],
        target,
      },
    });
  };

  const readExact = async (
    expected: KrProposal,
    target: KrTarget,
    isCurrent: IsCurrent,
  ): Promise<boolean> => {
    const actual = await document({
      operation: 'kr-read-proposal',
      proposalId: expected.proposalId,
    });
    return (
      isCurrent() &&
      actual?.proposalId === expected.proposalId &&
      sameRecord(actual.offered, expected.offered) &&
      sameRecord(actual.decision, expected.decision) &&
      sameSnapshot(target.snapshot, await readSnapshot(target.krRef)) &&
      isCurrent()
    );
  };

  const review = async (
    proposalId: string,
    action: AssistantReviewAction,
    isCurrent: IsCurrent,
  ): Promise<AssistantMeasurementReview | undefined> => {
    const current = offers.get(proposalId);
    if (!current || !isCurrent()) return undefined;
    const { krRef, exact } = current;
    const stillCurrent = (): boolean => isCurrent() && offers.get(proposalId) === current;
    const snapshot = await readSnapshot(krRef);
    if (!snapshot || snapshot.wipeBytes !== current.snapshot.wipeBytes || !stillCurrent())
      return undefined;
    const target = { krRef, snapshot };
    if (action === 'reconsider') {
      if (!exact.decision || !(await readExact(exact, target, stillCurrent)))
        return undefined;
      offers.set(proposalId, { ...current, snapshot });
      return 'reconsidered';
    }
    if (!sameSnapshot(current.snapshot, snapshot)) return undefined;
    const input = { proposalId, status: action, ver: randomUUID(), at: Date.now() };
    const prepared = await document({ operation: 'kr-prepare-decision', input });
    if (
      !stillCurrent() ||
      !prepared ||
      !validPreparedDecision(line, prepared, exact, input)
    )
      return undefined;
    if (!(await append(prepared, target, stillCurrent))) return undefined;
    const confirmed = await readExact(prepared, target, stillCurrent).catch(() => false);
    if (!confirmed) return 'unknown';
    offers.set(proposalId, {
      krRef,
      exact: { proposalId, offered: prepared.offered, decision: prepared.decision },
      snapshot,
    });
    return action;
  };

  return { append, write, review };
};
