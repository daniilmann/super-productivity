import { createHash } from 'node:crypto';
import { session } from 'electron';
import type { Session } from 'electron';
import type { WebContents, WebFrameMain } from 'electron';
import { MAX_TURN_BYTES } from './assistant-binding';
import type { AssistantScope } from './consent-broker';
import type { KrDocumentOperation, RequestKrDocument } from './kr-document';
import { hasOnlyFields, isDialogueText } from './dialogue-response';

export interface AssistantOwnerInput {
  readonly text: string;
  readonly krRef?: string;
}

type DraftOperation =
  | { operation: 'save'; input: AssistantOwnerInput }
  | { operation: 'read'; krRef?: string }
  | { operation: 'clear-after-wipe'; throughGeneration: number };

export type AssistantDraftRequest = DraftOperation & { scope: Readonly<AssistantScope> };
export type AssistantDraftReadResult =
  | { status: 'found'; input: AssistantOwnerInput }
  | { status: 'missing' }
  | { status: 'occupied' }
  | { status: 'failed' };
export type AssistantDraftResponse = boolean | AssistantDraftReadResult;

export interface AssistantDraftStore {
  read: (krRef?: string) => Promise<AssistantDraftReadResult>;
  save: (input: AssistantOwnerInput) => Promise<boolean>;
}

const READ_FAILED: AssistantDraftReadResult = { status: 'failed' };
const DRAFT_TIMEOUT_MS = 6_000;

export const getAssistantDraftSession = (profileId: string): Session => {
  const profileKey = createHash('sha256').update(JSON.stringify(profileId)).digest('hex');
  return session.fromPartition(`persist:planner-telos-assistant-${profileKey}`, {
    cache: false,
  });
};

const readResult = (reply: unknown, krRef?: string): AssistantDraftReadResult => {
  if (
    hasOnlyFields(reply, ['status']) &&
    (reply.status === 'missing' || reply.status === 'occupied')
  ) {
    return { status: reply.status };
  }
  if (!hasOnlyFields(reply, ['status', 'input']) || reply.status !== 'found') {
    return READ_FAILED;
  }
  const { input } = reply;
  if (
    !hasOnlyFields(input, ['text'], ['krRef']) ||
    !isDialogueText(input.text) ||
    Buffer.byteLength(input.text) > MAX_TURN_BYTES ||
    input.krRef !== krRef ||
    Object.hasOwn(input, 'krRef') !== (krRef !== undefined)
  ) {
    return READ_FAILED;
  }
  const { text } = input;
  return { status: 'found', input: krRef === undefined ? { text } : { text, krRef } };
};

export const createAssistantDraftChannel = (
  contents: WebContents,
  scope: Readonly<AssistantScope>,
  getLiveFrame: () => WebFrameMain | undefined,
  throughGeneration?: number,
): { store: AssistantDraftStore; requestKr: RequestKrDocument; close: () => void } => {
  let sequence = 0;
  let closed = false;
  const pending = new Map<
    string,
    { frame: WebFrameMain; finish: (reply: unknown) => void }
  >();

  const onReply = (
    event: Electron.IpcMainEvent,
    id: unknown,
    reply: unknown,
    ...extra: unknown[]
  ): void => {
    const request = typeof id === 'string' ? pending.get(id) : undefined;
    if (
      !closed &&
      request &&
      extra.length === 0 &&
      event.sender === contents &&
      event.senderFrame === request.frame &&
      getLiveFrame() === request.frame
    ) {
      request.finish(reply);
    }
  };
  contents.ipc.on('assistant-plugin:draft-reply', onReply);

  const request = async (
    operation: DraftOperation | KrDocumentOperation,
  ): Promise<unknown> => {
    const frame = getLiveFrame();
    if (closed || !frame) {
      return undefined;
    }
    const id = (++sequence).toString(36);
    return new Promise((resolve) => {
      const deadline = performance.now() + DRAFT_TIMEOUT_MS;
      const finish = (reply: unknown): void => {
        pending.delete(id);
        clearTimeout(timeout);
        resolve(!closed && performance.now() < deadline ? reply : undefined);
      };
      const timeout = setTimeout(() => {
        finish(undefined);
      }, DRAFT_TIMEOUT_MS);
      pending.set(id, { frame, finish });
      try {
        frame.send('assistant-plugin:draft-request', id, { ...operation, scope });
      } catch {
        finish(undefined);
      }
    });
  };

  let wipe: Promise<boolean> | undefined;
  const prepare = async (): Promise<boolean> => {
    if (throughGeneration === undefined) {
      return true;
    }
    if (
      !Number.isSafeInteger(throughGeneration) ||
      throughGeneration < 0 ||
      throughGeneration >= scope.generation
    ) {
      return false;
    }
    wipe ??= request({ operation: 'clear-after-wipe', throughGeneration }).then(
      (reply) => {
        if (reply === true) {
          return true;
        }
        wipe = undefined;
        return false;
      },
    );
    return wipe;
  };

  return {
    requestKr: ((operation: KrDocumentOperation) =>
      request(operation)) as RequestKrDocument,
    store: {
      read: async (krRef) =>
        (await prepare())
          ? readResult(
              await request(
                krRef === undefined
                  ? { operation: 'read' }
                  : { operation: 'read', krRef },
              ),
              krRef,
            )
          : READ_FAILED,
      save: async (input) =>
        (await prepare()) && (await request({ operation: 'save', input })) === true,
    },
    close: () => {
      closed = true;
      contents.ipc.off('assistant-plugin:draft-reply', onReply);
      for (const { finish } of pending.values()) {
        finish(undefined);
      }
    },
  };
};
