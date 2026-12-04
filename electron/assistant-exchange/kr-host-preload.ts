import { contextBridge, ipcRenderer } from 'electron';
import {
  KR_CAPTURE_BIND,
  KR_CAPTURE_READY,
  KR_CAPTURE_WRITE,
} from './kr-capture-protocol';
import type { KrCaptureBinding, KrCapturePreload } from './kr-capture-protocol';
import { KR_HOST_REPLY, KR_HOST_REQUEST } from './kr-host-protocol';
import { exposeKrProjection } from './kr-projection-preload';
import type { KrHostEnvelope, KrHostPreload } from './kr-host-protocol';

export const exposeKrHost = (): void => {
  if (!process.isMainFrame) return;

  exposeKrProjection();
  let captureConnected = false;
  const capture: KrCapturePreload = {
    connect: (receive) => {
      if (captureConnected || typeof receive !== 'function') return;
      captureConnected = true;
      ipcRenderer.on(KR_CAPTURE_BIND, (_event, binding: KrCaptureBinding | null) => {
        receive(binding);
      });
      ipcRenderer.send(KR_CAPTURE_READY);
    },
    write: (binding, command) => ipcRenderer.invoke(KR_CAPTURE_WRITE, binding, command),
  };
  let connected = false;
  const port: KrHostPreload = {
    capture,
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
