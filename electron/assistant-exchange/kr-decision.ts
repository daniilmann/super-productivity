import { uuidv7 } from 'uuidv7';
import type { KrPreparedDecision, KrProposal, RequestKrDocument } from './kr-document';
import { fitsRecord, readRecord, sameRecord } from './kr-format';
import type { KrHostChannel } from './kr-host-channel';
import type {
  KrDecisionExpectation,
  KrDecisionResult,
  KrLine,
  KrTarget,
  KrWriteScope,
} from './kr-host-protocol';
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

export interface KrDecisionReceipt {
  readonly expected: KrDecisionExpectation;
  readonly action: Exclude<AssistantReviewAction, 'reconsider'>;
  result: KrDecisionResult;
}

type ReadSnapshot = (krRef: string) => Promise<AssistantMeasurementSnapshot | undefined>;
type IsCurrent = () => boolean;

interface PendingDecision {
  readonly prepared: KrPreparedDecision;
  readonly target: KrTarget;
  readonly scope: KrWriteScope;
  readonly isCurrent: IsCurrent;
  sent: boolean;
}

interface KrDecisionJournal {
  append(
    prepared: KrPreparedDecision,
    target: KrTarget,
    scope: KrWriteScope,
    isCurrent: IsCurrent,
  ): Promise<void>;
  write(request: KrPreparedDecision): Promise<boolean>;
  review(
    proposalId: string,
    action: AssistantReviewAction,
    scope: KrWriteScope,
    isCurrent: IsCurrent,
  ): Promise<AssistantMeasurementReview | undefined>;
  check(proposalId: string): Promise<KrDecisionResult | undefined>;
}

export const createKrDecisionJournal = (
  line: KrLine,
  host: KrHostChannel,
  document: RequestKrDocument,
  readSnapshot: ReadSnapshot,
  offers: Map<string, RegisteredOffer>,
  receipts: Map<string, KrDecisionReceipt>,
  isLive: IsCurrent,
): KrDecisionJournal => {
  const pending = new Map<string, PendingDecision>();

  const append = async (
    prepared: KrPreparedDecision,
    target: KrTarget,
    scope: KrWriteScope,
    isCurrent: IsCurrent,
  ): Promise<void> => {
    const { proposalId } = prepared;
    if (!isCurrent() || pending.has(proposalId)) return;
    pending.set(proposalId, { prepared, target, scope, isCurrent, sent: false });
    try {
      await document({ operation: 'kr-append-decision', prepared });
    } catch {
      // The exact receipt was reserved before sending the host request.
    } finally {
      pending.delete(proposalId);
    }
  };

  const updateReceipt = (receipt: KrDecisionReceipt, result: unknown): void => {
    if (!isLive() || result !== receipt.action) return;
    receipt.result = receipt.action;
    const { proposalId, target, offered, decision } = receipt.expected;
    if (offers.has(proposalId))
      offers.set(proposalId, {
        krRef: target.krRef,
        exact: { proposalId, offered, decision },
        snapshot: target.snapshot,
      });
  };

  const write = async (request: KrPreparedDecision): Promise<boolean> => {
    const authorised = pending.get(request.proposalId);
    if (!authorised?.isCurrent() || authorised.sent) return false;
    const { prepared, target, scope } = authorised;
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
    const { proposalId, offered, decision, previousDecision } = prepared;
    if (prepared.snapshot)
      return (
        (await host.request({
          operation: 'append',
          append: {
            insert: decision,
            parents: previousDecision ? [offered, previousDecision] : [offered],
            target,
            scope,
          },
        })) === true
      );

    const action = readRecord(decision.value)?.['status'];
    if (action !== 'rejected' && action !== 'deferred') return false;
    const expected = { proposalId, target, offered, decision, previousDecision };
    const receipt: KrDecisionReceipt = { expected, action, result: 'unknown' };
    receipts.set(proposalId, receipt);
    updateReceipt(
      receipt,
      await host.request({ operation: 'appendDecision', scope, expected }),
    );
    return receipt.result === action;
  };

  const check = async (proposalId: string): Promise<KrDecisionResult | undefined> => {
    const receipt = receipts.get(proposalId);
    if (!receipt || !isLive()) return undefined;
    if (receipt.result === 'unknown') {
      const result = await host.request({
        operation: 'readDecision',
        expected: receipt.expected,
      });
      if (result === undefined) return undefined;
      updateReceipt(receipt, result);
    }
    return isLive() ? receipt.result : undefined;
  };

  const review = async (
    proposalId: string,
    action: AssistantReviewAction,
    scope: KrWriteScope,
    isCurrent: IsCurrent,
  ): Promise<AssistantMeasurementReview | undefined> => {
    const current = offers.get(proposalId);
    if (current?.krRef !== scope.krRef || !isCurrent()) return undefined;
    const { krRef, exact } = current;
    const stillCurrent = (): boolean => isCurrent() && offers.get(proposalId) === current;
    const snapshot = await readSnapshot(krRef);
    if (!snapshot || snapshot.wipeBytes !== current.snapshot.wipeBytes || !stillCurrent())
      return undefined;
    if (action === 'reconsider') {
      const actual = await document({ operation: 'kr-read-proposal', proposalId });
      if (
        !exact.decision ||
        actual?.proposalId !== proposalId ||
        !sameRecord(actual.offered, exact.offered) ||
        !sameRecord(actual.decision, exact.decision) ||
        !sameSnapshot(snapshot, await readSnapshot(krRef)) ||
        !stillCurrent()
      )
        return undefined;
      offers.set(proposalId, { ...current, snapshot });
      return 'reconsidered';
    }
    if (
      !sameSnapshot(current.snapshot, snapshot) ||
      receipts.get(proposalId)?.result === 'unknown'
    )
      return undefined;
    const input = { proposalId, status: action, ver: uuidv7(), at: Date.now() };
    const prepared = await document({ operation: 'kr-prepare-decision', input });
    if (
      !stillCurrent() ||
      !prepared ||
      !validPreparedDecision(line, prepared, exact, input)
    )
      return undefined;
    await append(prepared, { krRef, snapshot }, scope, stillCurrent);
    const receipt = receipts.get(proposalId);
    return isLive() && receipt?.expected.decision === prepared.decision
      ? receipt.result
      : undefined;
  };

  return { append, write, review, check };
};
