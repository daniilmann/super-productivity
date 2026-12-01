import { contextBridge, ipcRenderer } from 'electron';
import type { AssistantDraftRequest, AssistantDraftResponse } from './draft-channel';

type DraftHandler = (request: AssistantDraftRequest) => Promise<AssistantDraftResponse>;

if (process.isMainFrame) {
  let handler: DraftHandler | undefined;
  let ready = false;
  contextBridge.exposeInMainWorld('telosAssistantDrafts', {
    connect: (candidate: DraftHandler): void => {
      if (!ready && !handler && typeof candidate === 'function') {
        handler = candidate;
      }
    },
  });
  ipcRenderer.once('assistant-plugin:verify-document', () => {
    ready = true;
    ipcRenderer.send('assistant-plugin:document-ready', handler !== undefined);
  });
  ipcRenderer.on(
    'assistant-plugin:draft-request',
    (_event, id: string, request: AssistantDraftRequest) => {
      if (!ready || !handler) {
        return;
      }
      const reply = (result: AssistantDraftResponse): void => {
        ipcRenderer.send('assistant-plugin:draft-reply', id, result);
      };
      const failure = (): void => {
        reply(request.operation === 'read' ? { status: 'failed' } : false);
      };
      try {
        void Promise.resolve(handler(request)).then(reply, failure);
      } catch {
        failure();
      }
    },
  );
}
