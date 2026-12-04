import type { Injector } from '@angular/core';
import type { JournalExecutorApiV1 } from '../../../packages/plugin-api/src/journal-profile';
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
  context?:
    | import('@super-productivity/plugin-api').WeeklyMessageContext
    | JournalForwardedMessage,
];
export type PluginMessageHandler = Parameters<
  NonNullable<import('@super-productivity/plugin-api').PluginAPI['onMessage']>
>[0];

export const sendPluginMessage = (
  api: object,
  handler: PluginMessageHandler,
  message: unknown,
  context?:
    | import('@super-productivity/plugin-api').WeeklyMessageContext
    | JournalForwardedMessage,
): unknown => {
  if (context && 'executor' in context) {
    bindJournalExecutor(api, context);
    return handler(message, context.context);
  }
  return context === undefined ? handler(message) : handler(message, context);
};

export const resolvePluginMessageContext = (
  context: import('./weekly-task-port').CombinedMessageArgs[2],
  isCurrent: () => boolean,
  instance: import('./plugin-api.model').PluginInstance | undefined,
):
  | import('@super-productivity/plugin-api').WeeklyMessageContext
  | JournalForwardedMessage
  | undefined => {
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
