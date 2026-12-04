import type { Injector } from '@angular/core';
import type {
  AcceptedRef,
  WeeklyIntentRequest,
  WeeklyPluginMethods,
  WeeklySaveApplication,
  WeeklySaveAttempt,
  WeeklySaveCandidate,
  WeeklyTaskSaveState as SaveState,
  WeeklyTaskOverview,
  WeeklyTaskOverviewQuery,
} from '@super-productivity/plugin-api';
import { canonicalWeeklyJson } from '../features/tasks/weekly-planning/weekly-command-receipt';
import { WeeklyTaskService } from '../features/tasks/weekly-planning/weekly-task.service';
import { bindSaveState } from './save-confirmation/save-state.service';
import {
  WeeklyTaskSaveState,
  type PublishWeeklySaveState,
  type WeeklySaveEvidence,
} from './save-confirmation/weekly-task-save-state';
import {
  readWeeklyIntentRequest,
  WeeklyTaskCommandRegistry,
} from './weekly-task-command-registry';
import { WEEKLY_TASK_PLUGIN_ID, type WeeklyContextFactory } from './weekly-task-message';
import type { Task } from '../features/tasks/task.model';
import type { TaskService } from '../features/tasks/task.service';
import { requireNativeTaskUpdate } from '../features/tasks/weekly-planning/native-priority-capture';

export const updateNativeTask = (
  service: Pick<TaskService, 'update'>,
  id: string,
  changes: Partial<Task>,
  options?: { isIgnoreShortSyntax?: boolean },
): Promise<void> =>
  requireNativeTaskUpdate(changes, (patch) =>
    service.update(id, patch, options?.isIgnoreShortSyntax),
  );

export { WEEKLY_TASK_PLUGIN_ID, type PluginMessageArgs } from './weekly-task-message';
export const WEEKLY_TASK_OVERVIEW_METHOD = 'getWeeklyTaskOverview';
const MAX_TASK_ID_LENGTH = 256;
const readPermits = new WeakMap<object, () => boolean>();

type ApplyActiveCommand = WeeklyTaskService['executeActiveCommand'];
type Admission = NonNullable<Parameters<ApplyActiveCommand>[1]>;
type ForkTaskMethods = {
  applyWeeklyTaskCommand: (
    command: Parameters<WeeklyPluginMethods['applyWeeklyTaskCommand']>[0],
    permit?: object,
  ) => Promise<AcceptedRef>;
  bindWeeklyTaskMessage: (
    request: WeeklyIntentRequest,
    isCurrent: () => boolean,
  ) => WeeklyContextFactory;
  getWeeklyTaskSaveState: (
    ref: AcceptedRef['ref'],
    permit?: object,
    respond?: PublishWeeklySaveState,
  ) => Promise<SaveState>;
  applyWeeklyTaskSave: (
    ref: AcceptedRef['ref'],
    candidate: WeeklySaveCandidate,
    attempt: WeeklySaveAttempt,
    permit: object,
    evidence: WeeklySaveEvidence,
    signal: AbortSignal,
  ) => Promise<WeeklySaveApplication>;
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
): ForkTaskMethods => {
  const permits = new WeakMap<object, Admission>();
  const requireReadPermit = (permit?: object): (() => boolean) => {
    const isCurrent = permit && readPermits.get(permit);
    if (pluginId !== WEEKLY_TASK_PLUGIN_ID || !isCurrent?.()) {
      throw new Error('weeklyTaskUnavailable');
    }
    return isCurrent;
  };
  const applyWeeklyTaskCommand: ForkTaskMethods['applyWeeklyTaskCommand'] = async (
    command,
    permit,
  ) => {
    const admission = permit && permits.get(permit);
    if (!admission?.isCurrent()) throw new Error('weeklyTaskUnavailable');
    if (permit) permits.delete(permit);
    const { opId } = await injector
      .get(WeeklyTaskService)
      .executeActiveCommand(command, admission);
    return { state: 'accepted', ref: { opId, resultId: admission.receipt.resultId } };
  };
  return {
    applyWeeklyTaskCommand,
    bindWeeklyTaskMessage: (request, isDocumentCurrent) => {
      const canonical = canonicalWeeklyJson(request);
      return (isInstanceCurrent) => {
        const isCurrent = (): boolean =>
          pluginId === WEEKLY_TASK_PLUGIN_ID &&
          isDocumentCurrent() &&
          isInstanceCurrent();
        return {
          isCurrent,
          runWeeklyIntent: async (claimed, enqueue) => {
            if (!isCurrent()) throw new Error('weeklyTaskUnavailable');
            if (canonicalWeeklyJson(readWeeklyIntentRequest(claimed)) !== canonical) {
              throw new Error('invalidInput');
            }
            return injector
              .get(WeeklyTaskCommandRegistry)
              .run(pluginId, request, enqueue, isCurrent, async (command, admission) => {
                if (!admission) throw new Error('weeklyTaskUnavailable');
                const permit = {};
                permits.set(permit, admission);
                return (await applyWeeklyTaskCommand(command, permit)).ref;
              });
          },
        };
      };
    },
    getSyncedDataSaveState: bindSaveState(injector, pluginId),
    getWeeklyTaskOverview: async (query = {}, permit) => {
      requireReadPermit(permit);
      return injector.get(WeeklyTaskService).readOverview(query);
    },
    getWeeklyTaskSaveState: async (ref, permit, respond) =>
      injector.get(WeeklyTaskSaveState).read(ref, requireReadPermit(permit), respond),
    applyWeeklyTaskSave: async (ref, candidate, attempt, permit, evidence, signal) =>
      injector
        .get(WeeklyTaskSaveState)
        .apply(ref, candidate, attempt, requireReadPermit(permit), { evidence, signal }),
  };
};

export type CombinedMessageArgs = [
  pluginId: string,
  message: unknown,
  context?:
    | import('./weekly-task-message').PluginMessageArgs[2]
    | import('./journal-plugin-runtime').JournalForwardedMessage,
];
