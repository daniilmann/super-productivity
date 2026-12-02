import { deepEqual } from '@sp/sync-core';
import { PluginIframeMessageType } from '@super-productivity/plugin-api';
import type {
  AcceptedRef,
  WeeklyIntentReply,
  WeeklySaveCandidate,
} from '@super-productivity/plugin-api';
import { createEquals } from 'typia';
import type { WeeklySaveEvidence } from './save-confirmation/weekly-task-save-state';
import { readWeeklyIntentRequest } from './weekly-task-command-registry';
import { registerDocumentApi, type Registration } from './weekly-task-document-bootstrap';
import { weeklyMessageError } from './weekly-task-message';
import type { PluginIframeConfig } from './util/plugin-iframe.util';
import {
  createWeeklyReadPermit,
  parseWeeklyOverviewQuery,
  WEEKLY_TASK_OVERVIEW_METHOD,
  WEEKLY_TASK_PLUGIN_ID,
} from './weekly-task-port';

const LEGACY_BINDING_ATTRIBUTE = 'data-sp-save-document';
const SAVE_STATE_METHOD = 'getSyncedDataSaveState';
const WEEKLY_SAVE_METHOD = 'getWeeklyTaskSaveState';
const WEEKLY_INTENT = 'weeklyTaskIntent';
const isAcceptedRef = createEquals<AcceptedRef['ref']>();
const isIntentReply = createEquals<WeeklyIntentReply>();

type FrameWindow = Window & typeof globalThis;
type SavePublication = {
  callId: number;
  ref: AcceptedRef['ref'];
  candidate: WeeklySaveCandidate;
  evidence: WeeklySaveEvidence;
  permit: object;
};
type Connection = {
  source: FrameWindow;
  binding: string;
  port: MessagePort;
  isLive: () => boolean;
  saveCallId: number;
  savePublication?: SavePublication;
  saveLifetime?: AbortController;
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
    const connection: Connection = {
      source,
      binding,
      port: channel.port1,
      isLive,
      saveCallId: 0,
    };
    const revoke = (): void => {
      if (connections.get(config) !== connection) return;
      connections.delete(config);
      cleanups.delete(listener);
      iframe.removeEventListener('load', onLoad);
      channel.port1.close();
      connection.savePublication = undefined;
      connection.saveLifetime?.abort();
    };
    const onLoad = (): void => {
      if (!isLive()) revoke();
    };

    revokeRegistration();
    connections.set(config, connection);
    cleanups.set(listener, revoke);
    iframe.addEventListener('load', onLoad);
    return {
      binding,
      port: channel.port2,
      revoke,
      applySave: (callId, candidate, attempt) =>
        applyDocumentSave(config, connection, callId, candidate, attempt),
    };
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

export const renderDocumentBootstrap = (config: PluginIframeConfig): string => {
  const args = [
    registrationKey(config.bridgeToken),
    config.bridgeToken,
    config.bridgeGeneration,
    PluginIframeMessageType,
  ].map((value) => JSON.stringify(value));
  const weeklyApi =
    config.pluginId === WEEKLY_TASK_PLUGIN_ID &&
    config.manifest.id === WEEKLY_TASK_PLUGIN_ID
      ? `(${registerDocumentApi.toString()})(${args.join(', ')})`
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

const applyDocumentSave = async (
  config: PluginIframeConfig,
  connection: Connection,
  ...[callId, candidate, attempt]: Parameters<Registration['applySave']>
): ReturnType<Registration['applySave']> => {
  if (!connection.isLive()) return { state: 'unknown', reason: 'inactive' };
  const { savePublication, saveLifetime } = connection;
  if (
    !savePublication ||
    !saveLifetime ||
    savePublication.callId !== callId ||
    !deepEqual(candidate, savePublication.candidate)
  ) {
    return { state: 'unknown', reason: 'proof' };
  }
  connection.savePublication = undefined;
  return getBoundMethods(config).applyWeeklyTaskSave(
    savePublication.ref,
    savePublication.candidate,
    attempt,
    savePublication.permit,
    savePublication.evidence,
    saveLifetime.signal,
  );
};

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

const dispatchRead = async (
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
  const overview = data.method === WEEKLY_TASK_OVERVIEW_METHOD;
  const respond = (
    response: { result: unknown } | { error: string },
    publication?: SavePublication,
  ): void => {
    const type =
      'result' in response
        ? PluginIframeMessageType.API_RESPONSE
        : PluginIframeMessageType.API_ERROR;
    if (!isLive()) return;
    connection.port.postMessage({ type, callId, ...response });
    if (!overview && callId > connection.saveCallId) {
      const previous = connection.saveLifetime;
      connection.saveCallId = callId;
      connection.savePublication = publication;
      connection.saveLifetime = publication ? new AbortController() : undefined;
      previous?.abort();
    }
  };
  const inputError = overview ? 'invalidQuery' : 'invalidInput';
  if (
    Object.getPrototypeOf(data) !== Object.prototype ||
    Object.keys(data).length !== 7 ||
    !Array.isArray(args) ||
    args.length !== 1
  ) {
    respond({ error: inputError });
    return;
  }
  const arg: unknown = args[0];
  const permit = createWeeklyReadPermit(isLive);
  try {
    if (overview) {
      const query = parseWeeklyOverviewQuery(arg);
      respond({
        result: await getBoundMethods(config).getWeeklyTaskOverview(query, permit),
      });
    } else {
      if (
        !isAcceptedRef(arg) ||
        !arg.opId.trim() ||
        !arg.resultId.trim() ||
        arg.opId.length > 256 ||
        arg.resultId.length > 256
      )
        throw new Error('invalidInput');
      await getBoundMethods(config).getWeeklyTaskSaveState(
        arg,
        permit,
        (result, evidence) => {
          respond(
            { result },
            result.state === 'saved' && evidence
              ? { callId, ref: arg, candidate: result, evidence, permit }
              : undefined,
          );
        },
      );
    }
  } catch (error) {
    respond({
      error:
        error instanceof Error && error.message === inputError
          ? inputError
          : 'weeklyTaskUnavailable',
    });
  }
};

const dispatchIntent = async (
  event: MessageEvent<unknown>,
  config: PluginIframeConfig,
  data: Record<string, unknown>,
  message: Record<string, unknown>,
  isCurrent?: () => boolean,
): Promise<void> => {
  const connection = findConnection(config, event, data);
  if (!connection || !isCurrent?.()) return;
  const { messageId } = data;
  if (typeof messageId !== 'string' || !messageId.trim() || messageId.length > 256)
    return;
  const isLive = (): boolean => connection.isLive() && isCurrent();
  let isRunnerCurrent = isLive;
  const respond = (response: { result: WeeklyIntentReply } | { error: string }): void => {
    if (!isLive() || !isRunnerCurrent()) return;
    const type =
      'result' in response
        ? PluginIframeMessageType.MESSAGE_RESPONSE
        : PluginIframeMessageType.MESSAGE_ERROR;
    connection.port.postMessage({ type, messageId, ...response });
  };
  try {
    if (
      Object.getPrototypeOf(data) !== Object.prototype ||
      Object.keys(data).length !== 6 ||
      Object.getPrototypeOf(message) !== Object.prototype ||
      Object.keys(message).length !== 3
    ) {
      throw new Error('invalidInput');
    }
    const request = readWeeklyIntentRequest({
      mode: message.mode,
      intent: message.intent,
    });
    const bindContext = getBoundMethods(config).bindWeeklyTaskMessage(request, isLive);
    const result = await config.pluginBridge.sendMessageToPlugin(
      config.pluginId,
      { cmd: WEEKLY_INTENT, ...structuredClone(request) },
      (isInstanceCurrent) => {
        const context = bindContext(isInstanceCurrent);
        isRunnerCurrent = () => context.isCurrent();
        return context;
      },
    );
    if (!isIntentReply(result)) throw new Error('weeklyTaskUnavailable');
    respond({ result });
  } catch (error) {
    respond({ error: weeklyMessageError(error) });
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
      case WEEKLY_SAVE_METHOD:
        return dispatchRead(event, config, data, isCurrent);
      case 'applyWeeklyTaskCommand':
      case 'applyWeeklyTaskSave':
        return Promise.resolve();
    }
  }
  if (data?.type === PluginIframeMessageType.MESSAGE) {
    const message = asRecord(data.message);
    if (message?.cmd === WEEKLY_INTENT)
      return dispatchIntent(event, config, data, message, isCurrent);
  }
  return undefined;
};
