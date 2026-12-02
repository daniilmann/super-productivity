import { deepEqual } from '@sp/sync-core';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import type { Task } from '../task.model';
import { getProductWeek } from './week-calendar';
import {
  activeLifecycleChanges,
  type WeeklyLifecycleOutcome,
} from './weekly-active-outcome';
import type { WeeklyBatchIdentity } from './weekly-batch-outcome';
import type { WeeklyCommandReceipt } from './weekly-command-receipt';
import {
  getWeeklyToken,
  prepareWeeklyTransition,
  type ActiveWeeklyIntent,
  type WeeklyTime,
} from './weekly-task-state';
import type { Action } from '@ngrx/store';

export type PrepareWeeklyAction = (
  identity: WeeklyBatchIdentity,
  time: WeeklyTime,
) => Action;

export const prepareActiveLifecycle = (
  task: Task,
  intent: ActiveWeeklyIntent,
  requestId?: string,
  receipt?: WeeklyCommandReceipt,
  origin: WeeklyLifecycleOutcome['origin'] = 'manual',
): PrepareWeeklyAction => {
  const expectedToken = getWeeklyToken(task, 'active');
  return ({ clientId, opId }, time) => {
    if (intent.kind === 'plan' && !deepEqual(intent.week, getProductWeek(time.nowUtc))) {
      throw new Error('staleWeek');
    }
    const result = prepareWeeklyTransition(task, intent, {
      kind: origin,
      operation: { clientId, opId },
      requestId: requestId ?? opId,
      expectedToken,
      time,
    });
    if (!result.ok) throw new Error(result.error);
    const { fields } = result.value;
    if (!fields.weeklyPlanning) throw new Error('Missing prepared weekly planning');
    const weeklyOutcome: WeeklyLifecycleOutcome = {
      ...result.value,
      kind: intent.kind,
      origin,
      fields: { ...fields, weeklyPlanning: fields.weeklyPlanning },
      ...(fields.isDone && {
        reminderCleanup: {
          remindAt: typeof task.remindAt === 'number',
          deadlineRemindAt: typeof task.deadlineRemindAt === 'number',
        },
      }),
    };
    return TaskSharedActions.updateTask({
      task: { id: task.id, changes: activeLifecycleChanges(weeklyOutcome.fields) },
      weeklyOutcome,
      ...(receipt && { weeklyCommandReceipt: receipt }),
    });
  };
};
