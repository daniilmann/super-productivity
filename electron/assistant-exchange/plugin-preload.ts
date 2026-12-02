import { contextBridge, ipcRenderer } from 'electron';
import type { AssistantDraftRequest } from './draft-channel';
import type { KrDocumentOperation, KrDocumentHost } from './kr-document';
import type { AssistantMeasurementScope } from './measurement-package';

type DocumentRequest =
  | AssistantDraftRequest
  | (KrDocumentOperation & { scope: AssistantMeasurementScope });
type DocumentHandler = (request: DocumentRequest) => Promise<unknown>;

if (process.isMainFrame) {
  let handler: DocumentHandler | undefined;
  let ready = false;
  const exit = <K extends keyof KrDocumentHost>(
    operation: K,
    ...args: Parameters<KrDocumentHost[K]>
  ): ReturnType<KrDocumentHost[K]> =>
    (ready
      ? ipcRenderer.invoke('assistant-plugin:kr-exit', { operation, args })
      : Promise.resolve(undefined)) as ReturnType<KrDocumentHost[K]>;
  const kr: KrDocumentHost = {
    readOwnerTurn: (...args) => exit('readOwnerTurn', ...args),
    readMeasurementSnapshot: (...args) => exit('readMeasurementSnapshot', ...args),
    readJournal: (...args) => exit('readJournal', ...args),
    appendJournal: (...args) => exit('appendJournal', ...args),
  };
  contextBridge.exposeInMainWorld('telosAssistantDrafts', {
    kr,
    connect: (candidate: DocumentHandler): void => {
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
    (_event, id: string, request: DocumentRequest) => {
      if (!ready || !handler) {
        return;
      }
      const reply = (result: unknown): void => {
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
