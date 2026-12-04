import type {
  JournalMessageHandlerV1,
  PluginAPI,
  WeeklyMessageHandler,
} from '@super-productivity/plugin-api';

// Compiled against the package entry point as a plugin consumer.
export const registerMessageHandlers = (
  api: PluginAPI,
  journalHandler: JournalMessageHandlerV1,
  weeklyHandler: WeeklyMessageHandler,
): void => {
  api.onMessage?.(journalHandler);
  api.onMessage?.((_message, context) => context?.journalBinding);
  api.onWeeklyMessage?.(weeklyHandler);
};
