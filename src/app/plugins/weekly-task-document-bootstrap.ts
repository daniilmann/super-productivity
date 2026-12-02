import type { WeeklyIframeMethods } from '@super-productivity/plugin-api';

export type Registration = {
  binding: string;
  port: MessagePort;
  revoke: () => void;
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
): Partial<WeeklyIframeMethods> => {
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

  const { port, binding, revoke } = registration;
  const pending = new Map<number | string, Finish>();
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
  ): Promise<Result> => {
    const callId = ++nextCallId;
    return send(callId, { type: types.API_CALL, callId, method, args: [arg] }, sendError);
  };
  return {
    getWeeklyTaskOverview: (query = {}) =>
      read('getWeeklyTaskOverview', query, 'invalidQuery'),
    getWeeklyTaskSaveState: (ref) => read('getWeeklyTaskSaveState', ref, 'invalidInput'),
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
