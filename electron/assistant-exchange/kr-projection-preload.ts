import { contextBridge, ipcRenderer } from 'electron';
import {
  KR_BLOCK_LAYOUT,
  KR_BLOCK_PLACE,
  KR_BLOCK_REQUEST,
  KR_PROJECTION_SOURCE_CHANGED,
} from './kr-projection-protocol';
import type { KrBlockLayout, KrProjectionPreload } from './kr-projection-protocol';

export const exposeKrProjection = (): void => {
  const port: KrProjectionPreload = {
    watch: (id, receive) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        listId: string,
        version: number,
        layout: KrBlockLayout,
      ): void => {
        if (listId === id) receive(version, layout);
      };
      ipcRenderer.on(KR_BLOCK_LAYOUT, listener);
      return () => {
        ipcRenderer.off(KR_BLOCK_LAYOUT, listener);
      };
    },
    set: (id, version, list) => {
      ipcRenderer.send(KR_BLOCK_REQUEST, id, version, list);
    },
    place: (id, placements) => {
      ipcRenderer.send(KR_BLOCK_PLACE, id, placements);
    },
    sourceChanged: (documentId) => {
      ipcRenderer.send(KR_PROJECTION_SOURCE_CHANGED, documentId);
    },
  };
  contextBridge.exposeInMainWorld('plannerAssistantKrProjection', port);
};
