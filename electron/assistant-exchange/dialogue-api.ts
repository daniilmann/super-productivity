import type {
  AssistantAvailability,
  AssistantExchangePorts,
  AssistantPreview,
  AssistantRecipient,
  AssistantScope,
  AssistantSendResult,
  AssistantSurface,
} from './consent-broker';
import type { AssistantDraftInput, ReadAssistantSource } from './dialogue-provenance';
import type {
  AssistantDialogueResponse,
  AssistantQuoteRef,
  DialogueResponseFailure,
} from './dialogue-response';
import type {
  AssistantMeasurementPorts,
  AssistantMeasurementPreview,
  AssistantMeasurementReceipt,
  AssistantMeasurementReview,
  AssistantReviewAction,
  AssistantMeasurementSnapshot,
  AssistantVerifiedMeasurement,
} from './measurement-package';

export type AssistantDialogueStatus = AssistantSendResult | DialogueResponseFailure;

export interface AssistantDialogueTurn {
  turnId: string;
  input: string;
  response?: AssistantDialogueResponse;
}

export interface AssistantDialogueView {
  draft: string;
  turns: AssistantDialogueTurn[];
  measurements: AssistantVerifiedMeasurement[];
  measurementState?: {
    available: boolean;
    canReview?: true;
    attempts: AssistantMeasurementReceipt[];
  };
}

export interface AssistantOfferedMeasurement {
  turnId: string;
  krRef: string;
  quoteRef: AssistantQuoteRef;
  value: number;
  agent: Pick<AssistantRecipient, 'providerId' | 'model'>;
  offeredAtUtc: string;
}

interface AssistantRawReply {
  status: number;
  body: Uint8Array;
}

export interface AssistantOfferOrigin {
  readonly text: string;
  readonly snapshot: AssistantMeasurementSnapshot;
  isCurrent(): boolean;
}

export interface AssistantOAuthPort {
  canSignIn: (trust: string | undefined) => boolean;
  getAccount: (
    trust: string | undefined,
  ) => { label: string; binding: string } | undefined;
  signIn: (getTrust: () => string | undefined, signal: AbortSignal) => Promise<boolean>;
}

export type AssistantProviderTransport = Pick<
  AssistantDialogueRuntime,
  'getRecipient' | 'readCredential' | 'post' | 'oauth' | 'prepareTurn'
>;

export interface AssistantDialogueRuntime
  extends
    Pick<AssistantExchangePorts, 'getRecipient' | 'readCredential'>,
    AssistantMeasurementPorts {
  oauth?: AssistantOAuthPort;
  prepareTurn?: (payload: string) => string;
  readSource: ReadAssistantSource;
  post: (
    request: {
      recipient: Readonly<AssistantRecipient>;
      body: Uint8Array;
      signal?: AbortSignal;
    },
    credential: string,
  ) => Promise<AssistantRawReply | { status: 'incomplete' }>;
  registerOffered: (
    offer: AssistantOfferedMeasurement,
    scope: Readonly<AssistantScope>,
    origin?: AssistantOfferOrigin,
  ) => Promise<string | undefined> | Promise<void>;
  turnTimeoutMs?: number;
}

export interface AssistantDialoguePorts extends AssistantDialogueRuntime {
  getLiveSurface: () => AssistantSurface | undefined;
  getTrustBinding?: () => string | undefined;
}

export interface AssistantDialogue {
  updateDraft: (
    senderFrame: object,
    draft: AssistantDraftInput,
  ) => Promise<AssistantPreview | undefined>;
  prepareDraft: (
    senderFrame: object,
    draft: AssistantDraftInput,
  ) => Promise<{ preview?: AssistantPreview } | undefined>;
  getDialogue: (senderFrame: object) => AssistantDialogueView | undefined;
  getAvailability: () => Promise<AssistantAvailability>;
  getStatus: (senderFrame: object, bindingId: string) => AssistantDialogueStatus;
  send: (senderFrame: object, bindingId: string) => Promise<AssistantDialogueStatus>;
  previewMeasurements: (
    senderFrame: object,
    choices: unknown,
  ) => Promise<AssistantMeasurementPreview | undefined> | undefined;
  applyMeasurements: (
    senderFrame: object,
    preview: unknown,
  ) => Promise<AssistantMeasurementReceipt[] | undefined> | undefined;
  checkMeasurementDecision: (
    senderFrame: object,
    proposalId: string,
  ) => Promise<AssistantMeasurementReview | undefined> | undefined;
  measurementStatus: (
    senderFrame: object,
    attemptId: string,
  ) => Promise<AssistantMeasurementReceipt | undefined> | undefined;
  reviewMeasurement: (
    senderFrame: object,
    proposalId: string,
    action: AssistantReviewAction,
  ) => Promise<AssistantMeasurementReview | undefined> | undefined;
  restoreMeasurementDecisions: (
    senderFrame: object,
    decisions: readonly AssistantVerifiedMeasurement[],
  ) => void;
  restoreMeasurementReceipts: (
    senderFrame: object,
    receipts: readonly AssistantMeasurementReceipt[],
  ) => void;
  invalidateMeasurementPreview: (senderFrame: object) => void;
  cancel: (senderFrame: object, bindingId?: string) => void;
  revoke: () => void;
}
