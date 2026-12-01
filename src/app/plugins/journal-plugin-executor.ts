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
