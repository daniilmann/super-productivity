import { inject, Injector } from '@angular/core';
import { deepEqual } from '@sp/sync-core';
import { Store } from '@ngrx/store';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import {
  dispatchObservingAutoClose,
  type NativeAutoClose,
  type ObserveNativeAutoClose,
} from './native-auto-close-dispatch';
import { WeeklyCaptureRejected } from './weekly-batch-capture';
import { SnackService } from '../../../core/snack/snack.service';
import { T } from '../../../t.const';
import type { Task, TaskPriority } from '../task.model';
import type { TaskService } from '../task.service';
import { getWeeklyToken } from './weekly-task-state';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { WeeklyTaskService } from './weekly-task.service';
import { injectNativeTaskUpdate, type ActiveTasks } from './native-task-priority';
import { confirmNativeTaskUpdate } from './native-priority-capture';

// Legacy actions dispatch synchronously. A weekly result settles after admission and capture.
export type NativeTaskResult = Promise<boolean> | undefined;
export type { ObserveNativeAutoClose } from './native-auto-close-dispatch';

const rejectedCaptures = new WeakSet<Promise<boolean>>();

export const wasNativeCaptureRejected = (result: Promise<boolean>): boolean =>
  rejectedCaptures.has(result);

const injectWeeklyTaskLifecycle = (): ((
  task: Task | undefined,
  isDone: boolean,
  observeAutoClose?: ObserveNativeAutoClose,
) => Promise<void> | undefined) => {
  const injector = inject(Injector);
  const enabled = inject(WEEKLY_TASK_WRITE_ENABLED);
  return (task, isDone, observeAutoClose) =>
    enabled && task?.weeklyPlanning !== undefined
      ? injector
          .get(WeeklyTaskService)
          .executeNativeLifecycle(task, isDone, { observeAutoClose })
      : undefined;
};

const injectNativeTaskLifecycle = (
  readTask: (id: string) => Task | undefined,
): ((
  id: string,
  isDone: boolean,
  observeAutoClose?: ObserveNativeAutoClose,
) => NativeTaskResult) => {
  const store = inject(Store);
  const injector = inject(Injector);
  const apply = injectWeeklyTaskLifecycle();
  return (id, isDone, observeAutoClose) => {
    const pending = apply(readTask(id), isDone, observeAutoClose);
    if (!pending) {
      const action = TaskSharedActions.updateTask({ task: { id, changes: { isDone } } });
      dispatchObservingAutoClose(
        action,
        (value) => {
          store.dispatch(value);
        },
        observeAutoClose,
      );
      return undefined;
    }
    const result = pending.then(
      () => true,
      (error: unknown) => {
        if (error instanceof WeeklyCaptureRejected) rejectedCaptures.add(result);
        injector.get(SnackService).open({
          type: 'ERROR',
          msg: T.GLOBAL_SNACK.ACTION_REJECTED,
        });
        return false;
      },
    );
    return result;
  };
};

export const injectNativeTaskActions = (
  readTasks: () => ActiveTasks,
): {
  setDoneState: ReturnType<typeof injectNativeTaskLifecycle>;
  update: ReturnType<typeof injectNativeTaskUpdate>;
} => ({
  setDoneState: injectNativeTaskLifecycle((id) => readTasks()[id]),
  update: injectNativeTaskUpdate(readTasks),
});

const sameLifecycle = (current: Task, shown: Task): boolean =>
  deepEqual(getWeeklyToken(current, 'active'), getWeeklyToken(shown, 'active')) &&
  (current.weeklyPlanning === undefined) === (shown.weeklyPlanning === undefined);

export const bindBulkDone = (
  readTasks: () => ActiveTasks,
  service: Pick<TaskService, 'setDone' | 'setUnDone'>,
) => {
  const applyWeekly = injectWeeklyTaskLifecycle();
  const snack = inject(SnackService);
  return async (
    tasks: readonly Task[],
    isDone: boolean,
  ): Promise<{ accepted: number; rejected: number }> => {
    let accepted = 0;
    let rejected = 0;
    let captureRejected = false;
    const remaining = new Set(tasks.map(({ id }) => id));
    const autoCloses = new Map<string, NativeAutoClose>();
    const observe: ObserveNativeAutoClose = (close) => {
      autoCloses.set(close.parent.id, close);
    };

    for (const shownTask of tasks) {
      remaining.delete(shownTask.id);
      if (shownTask.isDone === isDone) continue;
      const observeAutoClose =
        isDone && shownTask.parentId && remaining.has(shownTask.parentId)
          ? observe
          : undefined;
      try {
        const auto = autoCloses.get(shownTask.id);
        if (auto && sameLifecycle(auto.parent, shownTask)) {
          if (await auto.confirm()) accepted++;
          else rejected++;
          continue;
        }
        const weekly = applyWeekly(shownTask, isDone, observeAutoClose);
        if (weekly) {
          await weekly;
          accepted++;
          continue;
        }
        const task = readTasks()[shownTask.id];
        if (!task || !sameLifecycle(task, shownTask)) {
          rejected++;
          continue;
        }
        const legacy = observeAutoClose
          ? service.setDone(task.id, observeAutoClose)
          : isDone
            ? service.setDone(task.id)
            : service.setUnDone(task.id);
        if (!legacy || (await legacy)) accepted++;
        else rejected++;
      } catch (error) {
        captureRejected ||= error instanceof WeeklyCaptureRejected;
        rejected++;
      }
    }
    if (rejected) {
      const detail = {
        msg: T.F.TASK.MULTI_SELECT.S.LIFECYCLE_PARTIAL,
        translateParams: { count: accepted },
      };
      if (
        !captureRejected ||
        !snack.appendToPersistentAction(T.F.SYNC.S.PERSIST_FAILED, detail)
      ) {
        snack.open({ type: 'ERROR', ...detail });
      }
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

export const applyPriorities = (
  tasks: readonly Task[],
  priority: TaskPriority | null,
  service: Pick<TaskService, 'update'>,
): Promise<number> =>
  applyTaskLifecyclesInOrder(tasks, (task) =>
    confirmNativeTaskUpdate({ priority }, (changes) => service.update(task.id, changes)),
  );
