import type { Injector } from '@angular/core';
import type {
  WeeklyMessageContext,
  WeeklyMessageHandler,
} from '@super-productivity/plugin-api';
import type {
  JournalExecutorApiV1,
  JournalMessageHandlerV1,
} from '../../../packages/plugin-api/src/journal-profile';
import { JOURNAL_PLUGIN_ID } from './journal-profile-value';
import type { JournalForwardedMessage } from './journal-plugin-runtime';

const executors = new WeakMap<object, JournalExecutorApiV1>();

export const installJournalExecutor = (api: object, pluginId: string): void => {
  if (pluginId !== JOURNAL_PLUGIN_ID) return;
  const methods: JournalExecutorApiV1 = {
    validateJournalProfileBinding: (binding) =>
      executors.get(api)?.validateJournalProfileBinding(binding) ??
      Promise.resolve(false),
    captureJournalWrite: (binding, request) =>
      executors.get(api)?.captureJournalWrite(binding, request) ??
      Promise.resolve({ state: 'rejected', code: 'profile-precondition' }),
  };
  Object.assign(api, methods);
};

export const bindJournalExecutor = (
  api: object,
  journal: JournalForwardedMessage,
): void => {
  executors.set(api, journal.executor);
};

export const unbindJournalExecutor = (api: object | undefined): void => {
  if (api) executors.delete(api);
};

export const createPluginMessageSender =
  (injector: Injector) =>
  async (
    pluginId: string,
    message: unknown,
    ...journal: [] | [JournalForwardedMessage]
  ): Promise<unknown> => {
    const { PluginRunner } = await import('./plugin-runner');
    return injector.get(PluginRunner).sendMessageToPlugin(pluginId, message, ...journal);
  };

export type PluginMessageInput = [
  message: unknown,
  context?: WeeklyMessageContext | JournalForwardedMessage,
];
export type PluginMessageHandler = JournalMessageHandlerV1;

type PluginMessageHandlers = {
  onMessage(handler: PluginMessageHandler): void;
  onWeeklyMessage(handler: WeeklyMessageHandler): void;
  send(api: object, pluginId: string, ...args: PluginMessageInput): unknown;
};

export const createPluginMessageHandlers = (): PluginMessageHandlers => {
  let messageHandler: PluginMessageHandler | undefined;
  let weeklyMessageHandler: WeeklyMessageHandler | undefined;

  return {
    onMessage: (handler: PluginMessageHandler): void => {
      messageHandler = handler;
    },
    onWeeklyMessage: (handler: WeeklyMessageHandler): void => {
      weeklyMessageHandler = handler;
    },
    send: (api: object, pluginId: string, ...[message, context]: PluginMessageInput) => {
      if (context && !('executor' in context)) {
        if (!weeklyMessageHandler) throw new Error('weeklyTaskUnavailable');
        return weeklyMessageHandler(message, context);
      }
      if (!messageHandler) {
        throw new Error(`Plugin ${pluginId} has no message handler registered`);
      }
      if (context) {
        bindJournalExecutor(api, context);
        return messageHandler(message, context.context);
      }
      return messageHandler(message);
    },
  };
};

export const resolvePluginMessageContext = (
  context: import('./weekly-task-port').CombinedMessageArgs[2],
  isCurrent: () => boolean,
  instance: import('./plugin-api.model').PluginInstance | undefined,
): PluginMessageInput[1] => {
  if (typeof context === 'function') {
    const weekly = context(isCurrent);
    if (!weekly.isCurrent()) throw new Error('weeklyTaskUnavailable');
    return weekly;
  }
  if (context && (instance !== context.instance || !context.isCurrent())) {
    throw new Error('Journal message registration is no longer current');
  }
  return context;
};

export const sendToPlugin = (
  apis: Map<string, import('./plugin-api').PluginAPI>,
  instances: WeakMap<
    import('./plugin-api').PluginAPI,
    import('./plugin-api.model').PluginInstance
  >,
  pluginId: string,
  message: unknown,
  context: import('./weekly-task-port').CombinedMessageArgs[2],
): Promise<unknown> => {
  const api = apis.get(pluginId);
  if (!api) throw new Error(`Plugin ${pluginId} not found or not loaded`);
  return api.__sendMessage(
    message,
    resolvePluginMessageContext(
      context,
      () => apis.get(pluginId) === api,
      instances.get(api),
    ),
  );
};
