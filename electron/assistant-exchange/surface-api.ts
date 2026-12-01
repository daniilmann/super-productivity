import type {
  AssistantAvailability,
  AssistantPreview,
  AssistantSendResult,
} from './consent-broker';

export type AssistantC1Availability = AssistantAvailability & {
  canSetCredential: boolean;
};

export interface AssistantC1Api {
  availability: () => Promise<AssistantC1Availability | undefined>;
  preview: (text: string) => Promise<AssistantPreview | undefined>;
  cancel: () => Promise<void>;
  send: (id: string) => Promise<AssistantSendResult | undefined>;
  status: (id: string) => Promise<AssistantSendResult | undefined>;
  setCredential: (credential: string) => Promise<boolean | undefined>;
}
