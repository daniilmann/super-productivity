import { contextBridge, ipcRenderer } from 'electron';

interface KrBlockRendererPort {
  draw(
    receive: (
      ticket: string,
      content: {
        kind: 'rows' | 'journal';
        overlay: boolean;
        height?: number;
        rows: readonly { value: string; detail: string }[];
      },
      offset: number,
    ) => void,
  ): void;
  offset(receive: (ticket: string, offset: number) => void): void;
  action(
    ticket: string,
    action:
      | 'draw-applied'
      | 'dismiss'
      | {
          kind: 'wheel';
          x: number;
          y: number;
          deltaX: number;
          deltaY: number;
        },
  ): void;
}

const port: KrBlockRendererPort = {
  draw: (receive) => {
    ipcRenderer.on(
      'assistant-kr-view:draw',
      (
        _event,
        ticket: string,
        content: Parameters<typeof receive>[1],
        offset: number,
      ) => {
        receive(ticket, content, offset);
      },
    );
  },
  offset: (receive) => {
    ipcRenderer.on(
      'assistant-kr-view:offset',
      (_event, ticket: string, offset: number) => {
        receive(ticket, offset);
      },
    );
  },
  action: (ticket, action) => {
    ipcRenderer.send('assistant-kr-view:action', ticket, action);
  },
};

contextBridge.exposeInMainWorld('plannerKrBlock', port);
export type { KrBlockRendererPort };
