import type { Injector } from '@angular/core';
import type {
  WeeklyTaskOverview,
  WeeklyTaskOverviewQuery,
} from '@super-productivity/plugin-api';
import { WeeklyTaskService } from '../features/tasks/weekly-planning/weekly-task.service';
import { bindSaveState } from './save-confirmation/save-state.service';

export const WEEKLY_TASK_PLUGIN_ID = 'sp-telos';
export const WEEKLY_TASK_OVERVIEW_METHOD = 'getWeeklyTaskOverview';
const MAX_TASK_ID_LENGTH = 256;
const readPermits = new WeakMap<object, () => boolean>();

type ForkTaskMethods = {
  getSyncedDataSaveState: ReturnType<typeof bindSaveState>;
  getWeeklyTaskOverview: (
    query?: WeeklyTaskOverviewQuery,
    permit?: object,
  ) => Promise<WeeklyTaskOverview>;
};

export const createWeeklyReadPermit = (isCurrent: () => boolean): object => {
  const permit = {};
  readPermits.set(permit, isCurrent);
  return permit;
};

export const parseWeeklyOverviewQuery = (value: unknown): WeeklyTaskOverviewQuery => {
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new Error('invalidQuery');
  }
  const keys = Object.keys(value);
  if (keys.length === 0) return {};
  if (keys.length === 1 && keys[0] === 'restoreTaskId' && 'restoreTaskId' in value) {
    const { restoreTaskId } = value;
    if (restoreTaskId === undefined) return {};
    if (
      typeof restoreTaskId === 'string' &&
      restoreTaskId.length > 0 &&
      restoreTaskId.length <= MAX_TASK_ID_LENGTH
    ) {
      return { restoreTaskId };
    }
  }
  throw new Error('invalidQuery');
};

export const createForkTaskMethods = (
  injector: Injector,
  pluginId: string,
): ForkTaskMethods => ({
  getSyncedDataSaveState: bindSaveState(injector, pluginId),
  getWeeklyTaskOverview: async (query = {}, permit): Promise<WeeklyTaskOverview> => {
    if (pluginId !== WEEKLY_TASK_PLUGIN_ID || !permit || !readPermits.get(permit)?.()) {
      throw new Error('weeklyTaskUnavailable');
    }
    return injector.get(WeeklyTaskService).readOverview(query);
  },
});
