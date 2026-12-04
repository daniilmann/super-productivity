import type {
  AssistantDialogueStatus,
  AssistantDialogueView,
} from './assistant-dialogue';
import type { AssistantAvailability, AssistantPreview } from './consent-broker';
import type { KrProfilePublicKey } from './kr-profile';

import type {
  AssistantMeasurementChoice,
  AssistantMeasurementPreview,
  AssistantMeasurementReceipt,
  AssistantMeasurementReview,
  AssistantReviewAction,
  AssistantMeasurementRecovery,
} from './measurement-package';

export type AssistantC1Availability = AssistantAvailability & {
  canSetCredential: boolean;
  oauth?: { canSignIn: boolean; account?: string };
};

export type AssistantC1DraftWarning =
  | 'unavailable'
  | 'read-failed'
  | 'save-failed'
  | 'replace-required';

export interface AssistantC1Draft {
  restored?: { text: string; preview?: AssistantPreview };
  warning?: AssistantC1DraftWarning;
}

export interface AssistantC1InitialDraft extends AssistantC1Draft {
  hasDialogue: boolean;
  needsWriteAdmission?: true;
  selection?: { label?: string; transferRef?: string };
}

export interface AssistantC1Preview {
  preview?: AssistantPreview;
  warning?: AssistantC1DraftWarning;
}

export interface AssistantC1Api {
  initializeDraft: () => Promise<AssistantC1InitialDraft | undefined>;
  retryDraftRead: () => Promise<AssistantC1Draft | undefined>;
  acceptDraftReplacement: () => Promise<void>;
  authorizeKeyResult: () => Promise<boolean | undefined>;
  removeKeyResult: () => Promise<boolean | undefined>;
  openJournal: (proposalId: string) => Promise<boolean | undefined>;
  dialogue: () => Promise<AssistantDialogueView | undefined>;
  availability: () => Promise<AssistantC1Availability | undefined>;
  preview: (
    text: string,
    transferRef?: string | null,
  ) => Promise<AssistantC1Preview | undefined>;
  cancel: () => Promise<void>;
  send: (id: string) => Promise<AssistantDialogueStatus | undefined>;
  status: (id: string) => Promise<AssistantDialogueStatus | undefined>;
  previewMeasurements: (
    choices: readonly AssistantMeasurementChoice[],
  ) => Promise<AssistantMeasurementPreview | undefined>;
  applyMeasurements: (
    preview: AssistantMeasurementPreview,
  ) => Promise<AssistantMeasurementReceipt[] | undefined>;
  reviewMeasurement: (
    proposalId: string,
    action: AssistantReviewAction,
  ) => Promise<AssistantMeasurementReview | undefined>;
  checkMeasurementDecision: (
    proposalId: string,
  ) => Promise<AssistantMeasurementReview | undefined>;
  measurementStatus: (
    attemptId: string,
  ) => Promise<AssistantMeasurementReceipt | undefined>;
  recoverMeasurements: (
    attemptId?: string,
  ) => Promise<Omit<AssistantMeasurementRecovery, 'decisions'> | undefined>;
  profileState: () => Promise<{ admitted: boolean; setupOnly: boolean } | undefined>;
  chooseProfile: () => Promise<boolean | undefined>;
  revokeProfile: () => Promise<boolean | undefined>;
  createProfileKey: () => Promise<KrProfilePublicKey | undefined>;
  signInChatGpt: () => Promise<boolean | undefined>;
  setCredential: (credential: string) => Promise<boolean | undefined>;
}
