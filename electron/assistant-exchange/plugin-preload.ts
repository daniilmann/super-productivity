import type { KrEvidenceRequest, KrVerifiedEvidencePort } from './kr-evidence-protocol';
import { contextBridge, ipcRenderer } from 'electron';
import type { AssistantDraftRequest } from './draft-channel';
import type { KrDocumentOperation, KrDocumentHost } from './kr-document';
import type { AssistantMeasurementScope } from './measurement-package';

type DocumentRequest =
  | AssistantDraftRequest
  | (KrDocumentOperation & { scope: AssistantMeasurementScope });
type DocumentHandler = (request: DocumentRequest) => Promise<unknown>;

// The sandboxed preload is emitted directly and can only require Electron.
const readArgument: typeof import('./kr-projection-protocol').KR_READ_DOCUMENT_ARGUMENT =
  '--planner-assistant-kr-read';
const revisionChannel: typeof import('./kr-projection-protocol').KR_EVIDENCE_REVISION =
  'assistant-plugin:kr-evidence-revision';
const readOnly = process.argv.includes(readArgument);
if (process.isMainFrame) {
  let handler: DocumentHandler | undefined;
  let ready = false;
  const connect = (candidate: DocumentHandler): void => {
    if (!ready && !handler && typeof candidate === 'function') handler = candidate;
  };
  if (readOnly) {
    contextBridge.exposeInMainWorld('plannerAssistantKrReadDocument', { connect });
  } else {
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
    contextBridge.exposeInMainWorld('telosAssistantDrafts', { kr, connect });
  }
  ipcRenderer.once('assistant-plugin:verify-document', () => {
    ready = true;
    ipcRenderer.send('assistant-plugin:document-ready', handler !== undefined);
  });
  ipcRenderer.on(
    'assistant-plugin:draft-request',
    (_event, id: string, request: DocumentRequest) => {
      if (!ready || !handler || (request.operation === 'kr-read-history') !== readOnly) {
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

const readKrEvidence = (request: KrEvidenceRequest): Promise<unknown> =>
  ipcRenderer.invoke('assistant-plugin:kr-evidence', request);

let revision: string | null = null;
const revisionListeners = new Set<() => void>();
if (process.isMainFrame) {
  ipcRenderer.on(revisionChannel, (_event, next: string | null) => {
    revision = next;
    for (const listener of revisionListeners) listener();
  });
}

const krEvidence: KrVerifiedEvidencePort = {
  revision: () => revision,
  onRevisionChange: (listener) => {
    revisionListeners.add(listener);
    return () => {
      revisionListeners.delete(listener);
    };
  },
  readRegistry: () =>
    readKrEvidence({ operation: 'read-registry' }) as ReturnType<
      KrVerifiedEvidencePort['readRegistry']
    >,
  observe: () =>
    readKrEvidence({ operation: 'observe' }) as ReturnType<
      KrVerifiedEvidencePort['observe']
    >,
  checkObservation: async (observationId) =>
    (await readKrEvidence({ operation: 'check-observation', observationId })) === true,
};
if (process.isMainFrame)
  contextBridge.exposeInMainWorld('plannerAssistantKrEvidence', krEvidence);
