import { contextBridge, ipcRenderer } from 'electron';
import { KR_HOST_REPLY, KR_HOST_REQUEST } from './kr-host-protocol';
import { exposeKrProjection } from './kr-projection-preload';
import type { KrHostEnvelope, KrHostPreload } from './kr-host-protocol';

export const exposeKrHost = (): void => {
  if (!process.isMainFrame) return;

  exposeKrProjection();
  let connected = false;
  const port: KrHostPreload = {
    connect: (handler) => {
      if (connected || typeof handler !== 'function') return;
      connected = true;
      ipcRenderer.on(KR_HOST_REQUEST, (_event, request: KrHostEnvelope) => {
        let sent = false;
        const reply = (value?: unknown): void => {
          if (sent) return;
          sent = true;
          ipcRenderer.send(KR_HOST_REPLY, request.documentId, request.requestId, value);
        };
        void Promise.resolve()
          .then(() =>
            handler(request, request.command.operation === 'status' ? reply : undefined),
          )
          .then(reply, () => {
            reply();
          });
      });
    },
  };
  contextBridge.exposeInMainWorld('plannerAssistantKrHost', port);
};
