import type { AssistantCommittedRef } from '../../src/app/op-log/persistence/assistant-journal.types';
import { assistantScope } from './assistant-binding';
import type { AssistantRecipient, AssistantScope } from './consent-broker';
import type { AssistantDialogueRuntime, AssistantOfferOrigin } from './dialogue-api';
import { hasOnlyFields } from './dialogue-response';
import type { AssistantMeasurement, AssistantQuoteRef } from './dialogue-response';

export interface AssistantVerifiedMeasurement {
  readonly proposalId: string;
  readonly turnId: string;
  readonly krRef: string;
  readonly quoteRef: Readonly<AssistantQuoteRef>;
  readonly value: number;
  readonly review?: AssistantMeasurementReview;
  readonly recovered?: true;
  readonly reconsiderBlocked?: true;
}

export type AssistantDecisionStatus = 'rejected' | 'deferred';
export type AssistantReviewAction = AssistantDecisionStatus | 'reconsider';
export type AssistantMeasurementReview =
  | AssistantDecisionStatus
  | 'reconsidered'
  | 'unknown';

export interface AssistantMeasurementRecovery {
  readonly completeness: 'complete' | 'partial';
  readonly receipts: AssistantRecoveredMeasurement[];
  readonly decisions: AssistantVerifiedMeasurement[];
}

export type AssistantMeasurementScope = Readonly<AssistantScope> & {
  readonly lineId: string;
};

export interface AssistantMeasurementSnapshot {
  readonly bytes: string;
  readonly wipeBytes: string | undefined;
}

export interface AssistantMeasurementChoice {
  readonly proposalId: string;
  readonly approvedValue: string;
}

export interface AssistantMeasurementRow extends AssistantMeasurementChoice {
  readonly krRef: string;
}

export interface AssistantMeasurementPreview {
  readonly bindingId: string;
  readonly rows: readonly AssistantMeasurementRow[];
}

export interface AssistantMeasurementRequest extends AssistantMeasurementRow {
  readonly scope: AssistantMeasurementScope;
  readonly attemptId: string;
  readonly snapshot: AssistantMeasurementSnapshot;
}

export interface AssistantMeasurementConsent {
  readonly bindingId: string;
  readonly atUtc: string;
  readonly rows: readonly (AssistantMeasurementRow & {
    attemptId: string;
    preparedDigest?: string;
  })[];
}

export interface AssistantMeasurementReceipt {
  readonly proposalId: string;
  readonly attemptId: string;
  readonly status: 'pending' | 'unknown' | 'committed' | 'failed';
  readonly saved?: true;
  readonly local?: {
    readonly fact: AssistantCommittedRef;
    readonly outcome: AssistantCommittedRef;
  };
}

export interface AssistantRecoveredMeasurement extends AssistantMeasurementReceipt {
  readonly decidedAt: number;
  readonly proposedValue: number;
}

export interface AssistantMeasurementPorts {
  canWriteMeasurement?: (krRef: string) => boolean;
  checkMeasurementDecision?: (
    scope: AssistantMeasurementScope,
    proposalId: string,
  ) => Promise<AssistantDecisionStatus | 'unknown' | undefined>;
  reviewMeasurement?: (
    scope: AssistantMeasurementScope,
    proposalId: string,
    action: AssistantReviewAction,
    isCurrent: () => boolean,
  ) => Promise<AssistantMeasurementReview | undefined>;
  /** Read-only preflight for the exact decision. */
  validateMeasurementChoice?: (
    scope: AssistantMeasurementScope,
    proposalId: string,
    approvedValue: string,
  ) => Promise<boolean>;
  readMeasurementSnapshot?: (
    scope: AssistantMeasurementScope,
    krRef: string,
  ) => Promise<AssistantMeasurementSnapshot | undefined>;
  prepareMeasurement?: (
    request: AssistantMeasurementRequest,
  ) => Promise<string | undefined>;
  releaseMeasurement?: (attemptId: string) => void;
  applyMeasurement?: (
    request: AssistantMeasurementRequest,
    consent?: AssistantMeasurementConsent,
  ) => Promise<AssistantMeasurementReceipt | undefined>;
  readMeasurementAttempt?: (
    scope: AssistantMeasurementScope,
    attemptId: string,
  ) => Promise<AssistantMeasurementReceipt | undefined>;
}

export const measurementScope = ({
  profileId,
  generation,
  lineId,
}: AssistantScope): AssistantMeasurementScope | undefined =>
  typeof lineId === 'string' && lineId.trim()
    ? { profileId, generation, lineId }
    : undefined;

export const registerMeasurementOffer = async (
  ports: Pick<AssistantDialogueRuntime, 'registerOffered'>,
  surfaceScope: AssistantScope,
  turnId: string,
  { providerId, model }: AssistantRecipient,
  { krRef, quoteRef, value }: AssistantMeasurement,
  origin?: AssistantOfferOrigin,
): Promise<AssistantVerifiedMeasurement | undefined> => {
  const scope = measurementScope(surfaceScope);
  const proposalId = await ports.registerOffered(
    {
      turnId,
      krRef,
      quoteRef: { ...quoteRef },
      value,
      agent: { providerId, model },
      offeredAtUtc: new Date().toISOString(),
    },
    scope ?? assistantScope(surfaceScope),
    origin,
  );
  return scope && typeof proposalId === 'string' && proposalId.trim()
    ? { proposalId, turnId, krRef, quoteRef: { ...quoteRef }, value }
    : undefined;
};

export const receiptFor = (
  { proposalId, attemptId }: AssistantMeasurementReceipt,
  receipt: AssistantMeasurementReceipt | undefined,
): AssistantMeasurementReceipt =>
  receipt?.proposalId === proposalId && receipt.attemptId === attemptId
    ? { ...receipt }
    : { proposalId, attemptId, status: 'unknown' };

export const mergeMeasurementReceipt = <T extends AssistantMeasurementReceipt>(
  previous: T,
  next: T,
): T => {
  if (
    previous.proposalId !== next.proposalId ||
    previous.attemptId !== next.attemptId ||
    previous.saved ||
    (previous.status === 'committed' && next.status !== 'committed') ||
    previous.status === 'failed' ||
    next.status === 'pending' ||
    (previous.status !== 'pending' && next.status === 'unknown')
  )
    return previous;
  return next;
};

export const measurementRowsMatch = (
  expected: AssistantMeasurementPreview,
  shown: unknown,
): boolean => {
  if (
    !hasOnlyFields(shown, ['bindingId', 'rows']) ||
    shown.bindingId !== expected.bindingId ||
    !Array.isArray(shown.rows) ||
    shown.rows.length !== expected.rows.length ||
    Object.keys(shown.rows).length !== shown.rows.length
  ) {
    return false;
  }
  const rows: unknown[] = shown.rows;
  return expected.rows.every(({ proposalId, approvedValue, krRef }, index) => {
    const row = rows[index];
    return (
      hasOnlyFields(row, ['proposalId', 'approvedValue', 'krRef']) &&
      row.proposalId === proposalId &&
      row.approvedValue === approvedValue &&
      row.krRef === krRef
    );
  });
};

export const mergeRecoveredDecisions = (
  offered: Map<string, AssistantVerifiedMeasurement>,
  decisions: readonly AssistantVerifiedMeasurement[],
): void => {
  for (const offer of decisions) {
    const previous = offered.get(offer.proposalId);
    if (
      !previous ||
      (offer.review &&
        offer.review !== 'unknown' &&
        (previous.review !== 'reconsidered' || offer.review === 'rejected'))
    ) {
      offered.set(offer.proposalId, {
        ...offer,
        recovered: previous?.recovered ?? offer.recovered,
      });
    }
  }
};
