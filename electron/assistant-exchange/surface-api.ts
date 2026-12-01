import type {
  AssistantDialogueStatus,
  AssistantDialogueView,
} from './assistant-dialogue';
import type { AssistantAvailability, AssistantPreview } from './consent-broker';

export type AssistantC1Availability = AssistantAvailability & {
  canSetCredential: boolean;
};

export interface AssistantC1Api {
  dialogue: () => Promise<AssistantDialogueView | undefined>;
  availability: () => Promise<AssistantC1Availability | undefined>;
  preview: (text: string) => Promise<AssistantPreview | undefined>;
  cancel: () => Promise<void>;
  send: (id: string) => Promise<AssistantDialogueStatus | undefined>;
  status: (id: string) => Promise<AssistantDialogueStatus | undefined>;
  setCredential: (credential: string) => Promise<boolean | undefined>;
}
