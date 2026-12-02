import type { AssistantOfferedMeasurement } from './dialogue-api';
import type {
  AssistantMeasurementScope,
  AssistantMeasurementSnapshot,
} from './measurement-package';

export interface KrRecord {
  readonly key: string;
  readonly value: string;
}

export interface KrOffer {
  readonly proposalId: string;
  readonly offered: KrRecord;
}

export interface KrProposal extends KrOffer {
  readonly decision?: KrRecord;
}

export interface KrPreparedDecision extends KrOffer {
  readonly decision: KrRecord;
  readonly previousDecision?: KrRecord;
  readonly snapshot?: AssistantMeasurementSnapshot;
}

export type KrJournalAppend =
  | (KrOffer & {
      readonly kind: 'offered';
      readonly snapshot: AssistantMeasurementSnapshot;
    })
  | (KrPreparedDecision & { readonly kind: 'decision' });

export type KrDecisionInput = {
  readonly proposalId: string;
  readonly ver: string;
  readonly at: number;
} & (
  | {
      readonly status: 'approved';
      readonly approvedValue: string;
      readonly snapshot: AssistantMeasurementSnapshot;
    }
  | { readonly status: 'rejected' | 'deferred' }
);

export interface KrDocumentHistory {
  readonly revision: string | null;
  readonly projection: {
    readonly incomplete: boolean;
    readonly history: readonly unknown[];
    readonly measurements: readonly unknown[];
  };
}

type Operation<Name extends string, Args, Reply> = Record<Name, [Args, Reply]>;
type KrDocumentOperations = Operation<
  'kr-read-history',
  { proposalId?: string },
  unknown
> &
  Operation<'kr-register-offered', { offer: AssistantOfferedMeasurement }, KrOffer> &
  Operation<
    'kr-can-prepare-approval',
    { proposalId: string; approvedValue: string },
    boolean
  > &
  Operation<'kr-prepare-decision', { input: KrDecisionInput }, KrPreparedDecision> &
  Operation<'kr-append-decision', { prepared: KrPreparedDecision }, boolean> &
  Operation<
    'kr-read-measurement-snapshot',
    { krRef: string },
    AssistantMeasurementSnapshot
  > &
  Operation<'kr-read-proposal', { proposalId: string }, KrProposal>;

type KrOperation = keyof KrDocumentOperations;
export type KrDocumentOperation = {
  [K in KrOperation]: { operation: K } & KrDocumentOperations[K][0];
}[KrOperation];
export type RequestKrDocument = <K extends KrOperation>(
  request: Extract<KrDocumentOperation, { operation: K }>,
) => Promise<KrDocumentOperations[K][1] | undefined>;

export interface KrOwnerTurn {
  readonly text: string;
  readonly bytes: string;
}

export interface KrDocumentHost {
  readOwnerTurn(
    scope: AssistantMeasurementScope,
    turnId: string,
    krRef: string,
  ): Promise<KrOwnerTurn | undefined>;
  readMeasurementSnapshot(
    scope: AssistantMeasurementScope,
    krRef: string,
  ): Promise<AssistantMeasurementSnapshot | undefined>;
  readJournal(
    scope: AssistantMeasurementScope,
    proposalId: string,
  ): Promise<readonly KrRecord[] | undefined>;
  appendJournal(
    scope: AssistantMeasurementScope,
    append: KrJournalAppend,
  ): Promise<boolean>;
}

export type KrDocumentExit = {
  [K in keyof KrDocumentHost]: { operation: K; args: Parameters<KrDocumentHost[K]> };
}[keyof KrDocumentHost];
