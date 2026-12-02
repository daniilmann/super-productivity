/** A display snapshot from the desktop host. It cannot authorize an assistant action. */
export interface AssistantKrDisplay {
  /** Each admitted snapshot has a new revision. Null withdraws the previous snapshot. */
  readonly revision: string | null;
  readonly incomplete: boolean;
  readonly history: readonly AssistantKrDisplayRow[];
  readonly measurements: readonly AssistantKrDisplayMeasurement[];
}

export interface AssistantKrDisplayRow {
  readonly proposalId: string;
  readonly status:
    | 'offered'
    | 'deferred'
    | 'rejected'
    | 'pending'
    | 'applied'
    | 'saved'
    | 'deleted'
    | 'incomplete';
  readonly offered: {
    readonly krRef: string;
    readonly value: number;
    readonly at: number;
    readonly quoteRef: { readonly start: number; readonly end: number };
    readonly agent: { readonly providerId: string; readonly model: string };
  };
  readonly decision?:
    | { readonly status: 'approved'; readonly approvedValue: string }
    | { readonly status: 'rejected' | 'deferred' };
}

/** A currently applicable displayed measurement. */
export interface AssistantKrDisplayMeasurement {
  readonly key: string;
  readonly krKey: string;
  readonly proposalId: string;
  readonly value: string;
  readonly at: number;
  readonly confirmation: 'applied' | 'saved';
}

/** Observe the current projection, optionally narrowed to the exact proposal ID. */
export type WatchAssistantKrProjection = (
  receive: (snapshot: AssistantKrDisplay) => void,
  proposalId?: string,
) => () => void;
