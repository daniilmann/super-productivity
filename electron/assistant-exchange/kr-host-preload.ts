import { contextBridge, ipcRenderer } from 'electron';
import { KR_HOST_REPLY, KR_HOST_REQUEST } from './kr-host-protocol';
import type { KrHostEnvelope, KrHostPreload } from './kr-host-protocol';

export const exposeKrHost = (): void => {
  if (!process.isMainFrame) return;

  let connected = false;
  const port: KrHostPreload = {
    connect: (handler) => {
      if (connected || typeof handler !== 'function') return;
      connected = true;
      ipcRenderer.on(KR_HOST_REQUEST, (_event, request: KrHostEnvelope) => {
        void Promise.resolve()
          .then(() => handler(request))
          .then(
            (value) => {
              ipcRenderer.send(
                KR_HOST_REPLY,
                request.documentId,
                request.requestId,
                value,
              );
            },
            () => {
              ipcRenderer.send(KR_HOST_REPLY, request.documentId, request.requestId);
            },
          );
      });
    },
  };
  contextBridge.exposeInMainWorld('plannerAssistantKrHost', port);
};
