import type { AssistantKrDisplay } from '@super-productivity/plugin-api';

export const KR_READ_DOCUMENT_ARGUMENT = '--planner-assistant-kr-read';
export const KR_PROJECTION_WATCH = 'assistant-kr-projection:watch';
export const KR_PROJECTION_UPDATE = 'assistant-kr-projection:update';
export const KR_PROJECTION_SOURCE_CHANGED = 'assistant-kr-projection:source-changed';
export const KR_EVIDENCE_REVISION = 'assistant-plugin:kr-evidence-revision';

export const incompleteKrDisplay: AssistantKrDisplay = {
  revision: null,
  incomplete: true,
  history: [],
  measurements: [],
};

export interface KrProjectionUpdate {
  readonly watchId: string;
  readonly sequence: number;
  readonly display: AssistantKrDisplay;
}

export interface KrProjectionPreload {
  watch(receive: (update: KrProjectionUpdate) => void): () => void;
  sourceChanged(documentId: string): void;
}
