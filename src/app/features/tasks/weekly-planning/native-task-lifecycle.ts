import { inject, Injector } from '@angular/core';
import { deepEqual } from '@sp/sync-core';
import { SnackService } from '../../../core/snack/snack.service';
import { T } from '../../../t.const';
import type { Task } from '../task.model';
import { getWeeklyToken } from './weekly-task-state';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { WeeklyTaskService } from './weekly-task.service';

// Legacy actions dispatch synchronously. A weekly result settles after admission and capture.
type NativeTaskResult = Promise<boolean> | undefined;

const injectWeeklyTaskLifecycle = (): ((
  task: Task | undefined,
  isDone: boolean,
) => Promise<void> | undefined) => {
  const injector = inject(Injector);
  const enabled = inject(WEEKLY_TASK_WRITE_ENABLED);
  return (task, isDone) =>
    enabled && task?.weeklyPlanning !== undefined
      ? injector.get(WeeklyTaskService).executeNativeLifecycle(task, isDone)
      : undefined;
};

export const injectNativeTaskLifecycle = (): ((
  task: Task | undefined,
  isDone: boolean,
) => NativeTaskResult) => {
  const injector = inject(Injector);
  const apply = injectWeeklyTaskLifecycle();
  return (task, isDone) =>
    apply(task, isDone)?.then(
      () => true,
      () => {
        injector.get(SnackService).open({
          type: 'ERROR',
          msg: T.GLOBAL_SNACK.ACTION_REJECTED,
        });
        return false;
      },
    );
};

export const injectSelectedTaskLifecycle = (
  readTask: (id: string) => Task | undefined,
  applyLegacy: (id: string, isDone: boolean) => NativeTaskResult,
) => {
  const applyWeekly = injectWeeklyTaskLifecycle();
  const snack = inject(SnackService);
  return async (
    tasks: readonly Task[],
    isDone: boolean,
  ): Promise<{ accepted: number; rejected: number }> => {
    let accepted = 0;
    let rejected = 0;
    for (const shownTask of tasks) {
      if (shownTask.isDone === isDone) continue;
      const weekly = applyWeekly(shownTask, isDone);
      if (weekly) {
        try {
          await weekly;
          accepted++;
        } catch {
          rejected++;
        }
        continue;
      }
      const task = readTask(shownTask.id);
      if (
        !task ||
        !deepEqual(getWeeklyToken(task, 'active'), getWeeklyToken(shownTask, 'active')) ||
        (task.weeklyPlanning === undefined) !== (shownTask.weeklyPlanning === undefined)
      ) {
        rejected++;
        continue;
      }
      const legacy = applyLegacy(task.id, isDone);
      if (!legacy || (await legacy)) accepted++;
      else rejected++;
    }
    if (rejected) {
      snack.open({
        type: 'ERROR',
        msg: T.F.TASK.MULTI_SELECT.S.LIFECYCLE_PARTIAL,
        translateParams: { count: accepted },
      });
    }
    return { accepted, rejected };
  };
};

export const afterTaskLifecycle = (result: NativeTaskResult, apply: () => void): void => {
  if (!result) {
    apply();
    return;
  }
  void result.then((accepted) => {
    if (accepted) apply();
  });
};

/** Returns the timeout handle so the task row can clear it when destroyed. */
export const createDoneAnimation =
  (setDoneState: (id: string, isDone: boolean) => NativeTaskResult) =>
  (
    id: string,
    isDone: boolean,
    setAnimation: (animate: boolean) => void,
  ): number | undefined => {
    setAnimation(!isDone);
    if (isDone) {
      void setDoneState(id, false);
      return undefined;
    }

    return window.setTimeout(() => {
      void setDoneState(id, true)?.then((accepted) => {
        if (!accepted) setAnimation(false);
      });
    }, 200);
  };

export const applyTaskLifecyclesInOrder = async <T>(
  tasks: readonly T[],
  apply: (task: T) => NativeTaskResult,
): Promise<number> => {
  let accepted = 0;
  for (const task of tasks) {
    const result = apply(task);
    if (!result || (await result)) accepted++;
  }
  return accepted;
};
