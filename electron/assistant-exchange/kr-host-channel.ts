import { randomUUID } from 'node:crypto';
import type { WebContents, WebFrameMain } from 'electron';
import type { KrReadAuthorityCapture } from '../../src/app/plugins/assistant-kr-readback-ports';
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

export const createKrHostChannel = (
  contents: WebContents,
  frame: WebFrameMain,
  line: KrLine,
  isLive: () => boolean,
  authority?: KrReadAuthorityCapture,
): KrHostChannel => {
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
  const opened = exchange({ operation: 'open', line, authority });
  return {
    request: async <K extends KrHostOperation>(
      command: { operation: K } & KrHostOperations[K][0],
    ): Promise<KrHostOperations[K][1] | undefined> => {
      if ((await opened) !== true) return undefined;
      return (await exchange(command as KrHostCommand)) as
        | KrHostOperations[K][1]
        | undefined;
    },
    close: (): void => {
      if (closed) return;
      closed = true;
      if (!contents.isDestroyed()) contents.ipc.off(KR_HOST_REPLY, onReply);
      for (const finish of pending.values()) finish();
      if (frameIsCurrent()) {
        try {
          send({ operation: 'close' }, randomUUID(), Date.now() + REPLY_TIMEOUT_MS);
        } catch {
          // A destroyed parent document has already lost its local host closure.
        }
      }
    },
  };
};
