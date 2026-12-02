import type {
  AssistantDialogueStatus,
  AssistantDialogueView,
} from './assistant-dialogue';
import type { AssistantAvailability, AssistantPreview } from './consent-broker';

import type {
  AssistantMeasurementChoice,
  AssistantMeasurementPreview,
  AssistantMeasurementReceipt,
} from './measurement-package';

export type AssistantC1Availability = AssistantAvailability & {
  canSetCredential: boolean;
};

export type AssistantC1DraftWarning =
  | 'unavailable'
  | 'read-failed'
  | 'save-failed'
  | 'replace-required';

export interface AssistantC1Draft {
  restored?: { text: string; preview: AssistantPreview };
  warning?: AssistantC1DraftWarning;
}

export interface AssistantC1InitialDraft extends AssistantC1Draft {
  hasDialogue: boolean;
  selection?: { label?: string };
}

export interface AssistantC1Preview {
  preview?: AssistantPreview;
  warning?: AssistantC1DraftWarning;
}

export interface AssistantC1Api {
  initializeDraft: () => Promise<AssistantC1InitialDraft | undefined>;
  retryDraftRead: () => Promise<AssistantC1Draft | undefined>;
  acceptDraftReplacement: () => Promise<void>;
  removeKeyResult: () => Promise<void>;
  dialogue: () => Promise<AssistantDialogueView | undefined>;
  availability: () => Promise<AssistantC1Availability | undefined>;
  preview: (text: string) => Promise<AssistantC1Preview | undefined>;
  cancel: () => Promise<void>;
  send: (id: string) => Promise<AssistantDialogueStatus | undefined>;
  status: (id: string) => Promise<AssistantDialogueStatus | undefined>;
  previewMeasurements: (
    choices: readonly AssistantMeasurementChoice[],
  ) => Promise<AssistantMeasurementPreview | undefined>;
  applyMeasurements: (
    preview: AssistantMeasurementPreview,
  ) => Promise<AssistantMeasurementReceipt[] | undefined>;
  measurementStatus: (
    attemptId: string,
  ) => Promise<AssistantMeasurementReceipt | undefined>;
  recoverMeasurements: () => Promise<AssistantMeasurementReceipt[] | undefined>;
  setCredential: (credential: string) => Promise<boolean | undefined>;
}
