import { randomUUID } from 'node:crypto';
import type { WebContents, WebFrameMain } from 'electron';
import type { KrReadAuthorityCapture } from '../../src/app/plugins/assistant-kr-readback-ports';
import { KR_PROJECTION_SOURCE_CHANGED } from './kr-projection-protocol';
import { KR_HOST_REPLY, KR_HOST_REQUEST } from './kr-host-protocol';
import type {
  KrHostCommand,
  KrHostEnvelope,
  KrHostOperation,
  KrHostOperations,
  KrLine,
} from './kr-host-protocol';

const REPLY_TIMEOUT_MS = 15_000;

export interface KrHostChannel {
  request<K extends KrHostOperation>(
    command: { operation: K } & KrHostOperations[K][0],
  ): Promise<KrHostOperations[K][1] | undefined>;
  close(): void;
}

const createExchange = (
  contents: WebContents,
  frame: WebFrameMain,
  isLive: () => boolean,
): {
  documentId: string;
  exchange: (command: KrHostCommand) => Promise<unknown>;
  close: (operation?: 'close' | 'closeRead') => void;
} => {
  const documentId = randomUUID();
  const pending = new Map<string, (value?: unknown) => void>();
  let closed = false;

  const frameIsCurrent = (): boolean =>
    !contents.isDestroyed() && !frame.detached && contents.mainFrame === frame;

  const onReply = (
    event: Electron.IpcMainEvent,
    envelopeId: unknown,
    requestId: unknown,
    value: unknown,
    ...extra: unknown[]
  ): void => {
    if (
      !closed &&
      isLive() &&
      frameIsCurrent() &&
      event.sender === contents &&
      event.senderFrame === frame &&
      envelopeId === documentId &&
      typeof requestId === 'string' &&
      !extra.length
    ) {
      pending.get(requestId)?.(value);
    }
  };

  const send = (command: KrHostCommand, requestId: string, deadline: number): void => {
    const message: KrHostEnvelope = { documentId, requestId, deadline, command };
    frame.send(KR_HOST_REQUEST, message);
  };

  const exchange = async (command: KrHostCommand): Promise<unknown> => {
    if (closed || !isLive() || !frameIsCurrent()) return undefined;
    const requestId = randomUUID();
    const deadline = Date.now() + REPLY_TIMEOUT_MS;
    return new Promise((resolve) => {
      const finish = (value?: unknown): void => {
        clearTimeout(timeout);
        pending.delete(requestId);
        resolve(Date.now() < deadline ? value : undefined);
      };
      const timeout = setTimeout(finish, REPLY_TIMEOUT_MS);
      pending.set(requestId, finish);
      try {
        send(command, requestId, deadline);
      } catch {
        finish();
      }
    });
  };

  contents.ipc.on(KR_HOST_REPLY, onReply);
  return {
    documentId,
    exchange,
    close: (operation?: 'close' | 'closeRead'): void => {
      if (closed) return;
      closed = true;
      if (!contents.isDestroyed()) contents.ipc.off(KR_HOST_REPLY, onReply);
      for (const finish of pending.values()) finish();
      if (operation && frameIsCurrent()) {
        try {
          send({ operation }, randomUUID(), Date.now() + REPLY_TIMEOUT_MS);
        } catch {
          // A destroyed parent document has already lost its local host closure.
        }
      }
    },
  };
};

export const checkKrStockPairing = async (
  contents: WebContents,
  frame: WebFrameMain,
  authority: KrReadAuthorityCapture,
  isLive: () => boolean,
): Promise<boolean> => {
  const channel = createExchange(contents, frame, isLive);
  try {
    return (await channel.exchange({ operation: 'checkPairing', authority })) === true;
  } finally {
    channel.close();
  }
};

export const createKrHostChannel = (
  contents: WebContents,
  frame: WebFrameMain,
  line: KrLine,
  isLive: () => boolean,
  authority?: KrReadAuthorityCapture,
  readOnly?: { authority: KrReadAuthorityCapture; changed: () => void },
): KrHostChannel => {
  const channel = createExchange(contents, frame, isLive);
  const sourceChanged = (event: Electron.IpcMainEvent, id: unknown): void => {
    if (
      event.sender === contents &&
      event.senderFrame === frame &&
      id === channel.documentId
    )
      readOnly?.changed();
  };
  if (readOnly) contents.ipc.on(KR_PROJECTION_SOURCE_CHANGED, sourceChanged);
  const opened = channel.exchange(
    readOnly
      ? { operation: 'openRead', line, authority: readOnly.authority }
      : { operation: 'open', line, authority },
  );
  return {
    request: async <K extends KrHostOperation>(
      command: { operation: K } & KrHostOperations[K][0],
    ): Promise<KrHostOperations[K][1] | undefined> => {
      if ((await opened) !== true) return undefined;
      return (await channel.exchange(command as KrHostCommand)) as
        | KrHostOperations[K][1]
        | undefined;
    },
    close: () => {
      if (readOnly && !contents.isDestroyed())
        contents.ipc.off(KR_PROJECTION_SOURCE_CHANGED, sourceChanged);
      channel.close(readOnly ? 'closeRead' : 'close');
    },
  };
};
