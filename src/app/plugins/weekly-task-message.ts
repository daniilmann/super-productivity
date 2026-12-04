import type { WeeklyMessageContext } from '@super-productivity/plugin-api';

export const WEEKLY_TASK_PLUGIN_ID = 'sp-telos';

export const isWeeklyCommandId = (value: string): boolean =>
  value.length <= 256 && !!value.trim();

export type WeeklyContextFactory = (
  isInstanceCurrent: () => boolean,
) => WeeklyMessageContext;
export type PluginMessageArgs = [
  pluginId: string,
  message: unknown,
  bindContext?: WeeklyContextFactory,
];

const commandErrors = new Set([
  'invalidInput',
  'unsupportedFormat',
  'requestIdConflict',
  'missingTask',
  'staleTask',
  'staleWeek',
  'uncertainTime',
  'incompleteSnapshot',
  'ambiguousRestore',
  'writeDisabled',
]);

export const weeklyMessageError = (error: unknown): string => {
  if (!(error instanceof Error)) return 'weeklyTaskUnavailable';
  if (error.message === 'Weekly task writes are disabled') return 'writeDisabled';
  if (error.message === 'Weekly task write needs fresh server time')
    return 'uncertainTime';
  return commandErrors.has(error.message) ? error.message : 'weeklyTaskUnavailable';
};
