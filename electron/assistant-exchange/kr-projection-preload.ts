import { contextBridge, ipcRenderer } from 'electron';

import {
  KR_PROJECTION_SOURCE_CHANGED,
  KR_PROJECTION_UPDATE,
  KR_PROJECTION_WATCH,
} from './kr-projection-protocol';
import type { KrProjectionPreload, KrProjectionUpdate } from './kr-projection-protocol';

export const exposeKrProjection = (): void => {
  const port: KrProjectionPreload = {
    watch(receive) {
      const watchId = crypto.randomUUID();
      const listener = (
        _event: Electron.IpcRendererEvent,
        update: KrProjectionUpdate,
      ): void => {
        if (update.watchId === watchId) receive(update);
      };
      ipcRenderer.on(KR_PROJECTION_UPDATE, listener);
      ipcRenderer.send(KR_PROJECTION_WATCH, watchId, true);
      return () => {
        ipcRenderer.off(KR_PROJECTION_UPDATE, listener);
        ipcRenderer.send(KR_PROJECTION_WATCH, watchId, false);
      };
    },
    sourceChanged: (documentId) => {
      ipcRenderer.send(KR_PROJECTION_SOURCE_CHANGED, documentId);
    },
  };
  contextBridge.exposeInMainWorld('plannerAssistantKrProjection', port);
};
