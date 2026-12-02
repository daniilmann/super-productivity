import { inject, Injector } from '@angular/core';
import { SnackService } from '../../../core/snack/snack.service';
import { T } from '../../../t.const';
import type { Task } from '../task.model';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { WeeklyTaskService } from './weekly-task.service';

// Legacy actions dispatch synchronously. A weekly result settles after admission and capture.
type NativeTaskResult = Promise<boolean> | undefined;

export const injectNativeTaskLifecycle = (): ((
  task: Task | undefined,
  isDone: boolean,
) => NativeTaskResult) => {
  const injector = inject(Injector);
  const enabled = inject(WEEKLY_TASK_WRITE_ENABLED);
  return (task, isDone) => {
    if (!enabled || task?.weeklyPlanning === undefined) return;
    return injector
      .get(WeeklyTaskService)
      .executeNativeLifecycle(task, isDone)
      .then(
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
