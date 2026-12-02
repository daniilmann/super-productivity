import type {
  ApplyWeeklyTaskSave,
  WeeklyDraftSaveMethod,
  WeeklyIframeMethods,
  WeeklySaveCandidate,
  WeeklyTaskSaveState,
} from '@super-productivity/plugin-api';

export type Registration = {
  binding: string;
  port: MessagePort;
  revoke: () => void;
  applySave: (
    callId: number,
    ...args: Parameters<ApplyWeeklyTaskSave>
  ) => ReturnType<ApplyWeeklyTaskSave>;
};

// Serialized into srcdoc. All runtime dependencies are local to the child realm
// or passed as arguments by renderDocumentBootstrap. Object.assign keeps object
// copies local when the bundler lowers spread syntax to module-level helpers.
export const registerDocumentApi = (
  key: string,
  bridgeToken: string,
  bridgeGeneration: number,
  types: {
    API_CALL: string;
    API_RESPONSE: string;
    API_ERROR: string;
    MESSAGE: string;
    MESSAGE_RESPONSE: string;
    MESSAGE_ERROR: string;
  },
): Partial<WeeklyIframeMethods & WeeklyDraftSaveMethod> => {
  type Finish = (reply?: { result: unknown } | { error: string }) => void;
  type Reply = {
    type: string;
    callId: number;
    messageId: string;
    result: unknown;
    error: string;
  };
  const parent = window.parent;
  const register = Reflect.get(parent, key) as
    | ((document: Document, source: Window) => Registration | undefined)
    | undefined;
  const registration = register?.(document, window);
  if (!registration) return {};

  const { port, binding, revoke, applySave } = registration;
  const pending = new Map<number | string, Finish>();
  const candidates = new WeakMap<WeeklySaveCandidate, number>();
  let nextCallId = 0;
  let closed = false;
  port.addEventListener('message', (event: MessageEvent<Reply>) => {
    const { type, callId, messageId, result, error } = event.data;
    switch (type) {
      case types.API_RESPONSE:
      case types.API_ERROR:
        if (typeof callId === 'number') {
          pending.get(callId)?.(type === types.API_RESPONSE ? { result } : { error });
        }
        break;
      case types.MESSAGE_RESPONSE:
      case types.MESSAGE_ERROR:
        if (typeof messageId === 'string') {
          pending.get(messageId)?.(
            type === types.MESSAGE_RESPONSE ? { result } : { error },
          );
        }
        break;
    }
  });
  window.addEventListener(
    'pagehide',
    () => {
      closed = true;
      revoke();
      port.close();
      for (const [id, finish] of pending) {
        finish(typeof id === 'string' ? undefined : { error: 'weeklyTaskUnavailable' });
      }
    },
    { once: true },
  );
  port.start();

  const send = <Result>(
    id: number | string,
    envelope: object,
    sendError: string,
  ): Promise<Result> =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error('weeklyTaskUnavailable'));
        return;
      }
      if (pending.has(id)) {
        reject(new Error('invalidInput'));
        return;
      }
      const finish: Finish = (reply) => {
        pending.delete(id);
        window.clearTimeout(timeout);
        if (reply && 'error' in reply) reject(new Error(reply.error));
        else if (reply) resolve(reply.result as Result);
        else if (typeof id === 'string') resolve({ state: 'unknown' } as Result);
        else reject(new Error('API call timeout'));
      };
      const timeout = window.setTimeout(() => {
        finish();
      }, 30000);
      pending.set(id, finish);
      try {
        parent.postMessage(
          Object.assign({}, envelope, {
            bridgeToken,
            bridgeGeneration,
            documentBinding: binding,
          }),
          '*',
        );
      } catch {
        finish({ error: sendError });
      }
    });

  const read = <Result>(
    method: string,
    arg: unknown,
    sendError: string,
    onResult?: (result: Result, callId: number) => void,
  ): Promise<Result> => {
    const callId = ++nextCallId;
    const response = send<Result>(
      callId,
      { type: types.API_CALL, callId, method, args: [arg] },
      sendError,
    );
    return onResult
      ? response.then((result) => {
          if (!closed) onResult(result, callId);
          return result;
        })
      : response;
  };
  return {
    getWeeklyTaskOverview: (query = {}) =>
      read('getWeeklyTaskOverview', query, 'invalidQuery'),
    getWeeklyTaskSaveState: (ref) =>
      read<WeeklyTaskSaveState>(
        'getWeeklyTaskSaveState',
        ref,
        'invalidInput',
        (result, callId) => {
          if (result.state === 'saved') candidates.set(result, callId);
        },
      ),
    applyWeeklyTaskSave: (candidate, attempt) => {
      if (closed) return Promise.resolve({ state: 'unknown', reason: 'inactive' });
      const callId = candidates.get(candidate);
      if (callId === undefined)
        return Promise.resolve({ state: 'unknown', reason: 'proof' });
      candidates.delete(candidate);
      return applySave(callId, candidate, attempt);
    },
    sendWeeklyTaskIntent: (request, messageId) => {
      if (typeof messageId !== 'string' || !messageId.trim() || messageId.length > 256) {
        return Promise.reject(new Error('invalidInput'));
      }
      return send(
        messageId,
        {
          type: types.MESSAGE,
          messageId,
          message: Object.assign({}, request, { cmd: 'weeklyTaskIntent' }),
        },
        'invalidInput',
      );
    },
  };
};
