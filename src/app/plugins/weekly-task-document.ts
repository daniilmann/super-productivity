import { PluginIframeMessageType } from '@super-productivity/plugin-api';
import type {
  WeeklyPluginMethods,
  WeeklyTaskOverview,
} from '@super-productivity/plugin-api';
import type { PluginIframeConfig } from './util/plugin-iframe.util';
import {
  createWeeklyReadPermit,
  parseWeeklyOverviewQuery,
  WEEKLY_TASK_OVERVIEW_METHOD,
  WEEKLY_TASK_PLUGIN_ID,
} from './weekly-task-port';

const LEGACY_BINDING_ATTRIBUTE = 'data-sp-save-document';
const SAVE_STATE_METHOD = 'getSyncedDataSaveState';

type FrameWindow = Window & typeof globalThis;
type Registration = {
  binding: string;
  port: MessagePort;
  revoke: () => void;
};
type Connection = {
  source: FrameWindow;
  binding: string;
  port: MessagePort;
  isLive: () => boolean;
};

const connections = new WeakMap<PluginIframeConfig, Connection>();
const cleanups = new WeakMap<EventListener, () => void>();
const registrationKey = (bridgeToken: string): string =>
  `__spWeeklyDocument_${bridgeToken}`;

export const unmount = (listener: EventListener): void => cleanups.get(listener)?.();

export const mount = (
  config: PluginIframeConfig,
  listener: EventListener,
  getIframe: () => HTMLIFrameElement | null,
  isMounted: () => boolean,
): void => {
  if (
    config.pluginId !== WEEKLY_TASK_PLUGIN_ID ||
    config.manifest.id !== WEEKLY_TASK_PLUGIN_ID
  ) {
    return;
  }
  unmount(listener);
  const key = registrationKey(config.bridgeToken);
  const revokeRegistration = (): void => {
    Reflect.deleteProperty(window, key);
    cleanups.delete(listener);
  };
  const register = (
    document: Document,
    source: FrameWindow,
  ): Registration | undefined => {
    const iframe = getIframe();
    if (
      cleanups.get(listener) !== revokeRegistration ||
      !isMounted() ||
      !iframe ||
      iframe.contentDocument !== document ||
      iframe.contentWindow !== source ||
      document.defaultView !== source
    ) {
      return;
    }

    const channel = new source.MessageChannel();
    const binding = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    const isLive = (): boolean =>
      connections.get(config) === connection &&
      isMounted() &&
      getIframe() === iframe &&
      iframe.contentDocument === document &&
      iframe.contentWindow === source &&
      document.defaultView === source;
    const connection = { source, binding, port: channel.port1, isLive };
    const revoke = (): void => {
      if (connections.get(config) !== connection) return;
      connections.delete(config);
      cleanups.delete(listener);
      iframe.removeEventListener('load', onLoad);
      channel.port1.close();
    };
    const onLoad = (): void => {
      if (!isLive()) revoke();
    };

    revokeRegistration();
    connections.set(config, connection);
    cleanups.set(listener, revoke);
    iframe.addEventListener('load', onLoad);
    return { binding, port: channel.port2, revoke };
  };
  cleanups.set(listener, revokeRegistration);
  Object.defineProperty(window, key, { configurable: true, value: register });
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;

const findConnection = (
  config: PluginIframeConfig,
  event: MessageEvent<unknown>,
  data: Record<string, unknown>,
): Connection | undefined => {
  const connection = connections.get(config);
  if (
    connection &&
    event.isTrusted &&
    event.source === connection.source &&
    data.bridgeToken === config.bridgeToken &&
    data.bridgeGeneration === config.bridgeGeneration &&
    data.documentBinding === connection.binding &&
    connection.isLive()
  ) {
    return connection;
  }
  return undefined;
};

export const matches = (
  config: PluginIframeConfig,
  event: MessageEvent<unknown>,
  iframe: HTMLIFrameElement | null,
  iframeDocument: Document | null,
): boolean => {
  const data = asRecord(event.data);
  if (!data) return false;
  if (data.method !== SAVE_STATE_METHOD) return !!findConnection(config, event, data);
  const documentRoot = iframeDocument?.documentElement;
  return (
    !!iframe &&
    iframe.contentWindow === event.source &&
    iframe.contentDocument === iframeDocument &&
    !!data.documentBinding &&
    documentRoot?.getAttribute(LEGACY_BINDING_ATTRIBUTE) === data.documentBinding
  );
};

// Serialized into srcdoc. All runtime dependencies are local to the child realm
// or passed as arguments by renderDocumentBootstrap.
const registerOverview = (
  key: string,
  bridgeToken: string,
  bridgeGeneration: number,
  apiCall: string,
  apiResponse: string,
  apiError: string,
): Partial<WeeklyPluginMethods> => {
  type PendingRead = {
    resolve: (value: WeeklyTaskOverview) => void;
    reject: (error: Error) => void;
    timeout: number;
  };
  type ApiReply = {
    type: string;
    callId: number;
    result: WeeklyTaskOverview;
    error: string;
  };
  const parent = window.parent;
  const register = Reflect.get(parent, key) as
    | ((document: Document, source: Window) => Registration | undefined)
    | undefined;
  const registration = register?.(document, window);
  if (!registration) return {};

  const { port, binding, revoke } = registration;
  const pending = new Map<number, PendingRead>();
  let nextCallId = 0;
  let closed = false;
  port.addEventListener('message', (event: MessageEvent<ApiReply>) => {
    const data = event.data;
    if (data.type !== apiResponse && data.type !== apiError) return;
    const read = pending.get(data.callId);
    if (!read) return;
    pending.delete(data.callId);
    window.clearTimeout(read.timeout);
    if (data.type === apiResponse) read.resolve(data.result);
    else read.reject(new Error(data.error));
  });
  window.addEventListener(
    'pagehide',
    () => {
      closed = true;
      revoke();
      port.close();
      for (const read of pending.values()) {
        window.clearTimeout(read.timeout);
        read.reject(new Error('weeklyTaskUnavailable'));
      }
      pending.clear();
    },
    { once: true },
  );
  port.start();

  return {
    getWeeklyTaskOverview: (query = {}) =>
      new Promise<WeeklyTaskOverview>((resolve, reject) => {
        if (closed) {
          reject(new Error('weeklyTaskUnavailable'));
          return;
        }
        const callId = ++nextCallId;
        const timeout = window.setTimeout(() => {
          pending.delete(callId);
          reject(new Error('API call timeout'));
        }, 30000);
        pending.set(callId, { resolve, reject, timeout });
        try {
          parent.postMessage(
            {
              type: apiCall,
              bridgeToken,
              bridgeGeneration,
              documentBinding: binding,
              callId,
              method: 'getWeeklyTaskOverview',
              args: [query],
            },
            '*',
          );
        } catch {
          pending.delete(callId);
          window.clearTimeout(timeout);
          reject(new Error('invalidQuery'));
        }
      }),
  };
};

export const renderDocumentBootstrap = (config: PluginIframeConfig): string => {
  const args = [
    registrationKey(config.bridgeToken),
    config.bridgeToken,
    config.bridgeGeneration,
    PluginIframeMessageType.API_CALL,
    PluginIframeMessageType.API_RESPONSE,
    PluginIframeMessageType.API_ERROR,
  ].map((value) => JSON.stringify(value));
  const weeklyApi =
    config.pluginId === WEEKLY_TASK_PLUGIN_ID &&
    config.manifest.id === WEEKLY_TASK_PLUGIN_ID
      ? `(${registerOverview.toString()})(${args.join(', ')})`
      : '{}';
  return `
        const documentBinding = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
        document.documentElement.setAttribute('${LEGACY_BINDING_ATTRIBUTE}', documentBinding);
        const weeklyIframeApi = ${weeklyApi};
  `;
};

const getBoundMethods = (
  config: PluginIframeConfig,
): NonNullable<PluginIframeConfig['boundMethods']> =>
  (config.boundMethods ??= config.pluginBridge.createBoundMethods(
    config.pluginId,
    config.manifest,
  ));

const dispatchLegacySaveState = async (
  event: MessageEvent<unknown>,
  config: PluginIframeConfig,
  { callId, args = [] }: Record<string, unknown>,
  isCurrent?: () => boolean,
): Promise<void> => {
  if (!callId || !(isCurrent?.() ?? true)) return;
  const methods = getBoundMethods(config);
  const source = event.source as Window | null;
  try {
    await methods.getSyncedDataSaveState((args as readonly unknown[])[0], (result) => {
      if (!(isCurrent?.() ?? true)) return;
      source?.postMessage(
        { type: PluginIframeMessageType.API_RESPONSE, callId, result },
        '*',
      );
    });
  } catch (error) {
    if (!(isCurrent?.() ?? true)) return;
    source?.postMessage(
      {
        type: PluginIframeMessageType.API_ERROR,
        callId,
        error: error instanceof Error ? error.message : 'Unknown error',
      },
      '*',
    );
  }
};

const dispatchOverview = async (
  event: MessageEvent<unknown>,
  config: PluginIframeConfig,
  data: Record<string, unknown>,
  isCurrent?: () => boolean,
): Promise<void> => {
  const connection = findConnection(config, event, data);
  if (!connection || !isCurrent?.()) return;
  const { callId, args } = data;
  if (typeof callId !== 'number' || !Number.isSafeInteger(callId) || callId <= 0) return;
  const isLive = (): boolean => connection.isLive() && isCurrent();
  const respond = (
    response: { result: WeeklyTaskOverview } | { error: string },
  ): void => {
    const type =
      'result' in response
        ? PluginIframeMessageType.API_RESPONSE
        : PluginIframeMessageType.API_ERROR;
    if (isLive()) connection.port.postMessage({ type, callId, ...response });
  };

  let query: ReturnType<typeof parseWeeklyOverviewQuery>;
  try {
    if (
      Object.getPrototypeOf(data) !== Object.prototype ||
      Object.keys(data).length !== 7 ||
      !Array.isArray(args) ||
      args.length !== 1
    ) {
      throw new Error('invalidQuery');
    }
    query = parseWeeklyOverviewQuery(args[0]);
  } catch {
    respond({ error: 'invalidQuery' });
    return;
  }

  const permit = createWeeklyReadPermit(isLive);
  try {
    const result = await getBoundMethods(config).getWeeklyTaskOverview(query, permit);
    respond({ result });
  } catch {
    respond({ error: 'weeklyTaskUnavailable' });
  }
};

export const dispatchDocumentMessage = (
  event: MessageEvent<unknown>,
  config: PluginIframeConfig,
  isCurrent?: () => boolean,
): Promise<void> | undefined => {
  const data = asRecord(event.data);
  if (data?.type === PluginIframeMessageType.API_CALL) {
    switch (data.method) {
      case SAVE_STATE_METHOD:
        return dispatchLegacySaveState(event, config, data, isCurrent);
      case WEEKLY_TASK_OVERVIEW_METHOD:
        return dispatchOverview(event, config, data, isCurrent);
      case 'getWeeklyTaskSaveState':
      case 'applyWeeklyTaskCommand':
        return Promise.resolve();
    }
  }
  if (
    data?.type === PluginIframeMessageType.MESSAGE &&
    asRecord(data.message)?.cmd === 'weeklyTaskIntent'
  ) {
    return Promise.resolve();
  }
  return undefined;
};
