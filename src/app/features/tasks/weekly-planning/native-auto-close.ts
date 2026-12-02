import { inject, Injector } from '@angular/core';
import type { Action } from '@ngrx/store';
import { EMPTY, of, type Observable } from 'rxjs';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import type { Task, TaskState } from '../task.model';
import { nativeAutoCloseObservers } from './native-auto-close-dispatch';
import { observeAutoCloseCapture } from './weekly-batch-capture';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { WeeklyTaskService } from './weekly-task.service';

export const injectAutoCloseParent = () => {
  const injector = inject(Injector);
  const weeklyEnabled = inject(WEEKLY_TASK_WRITE_ENABLED);
  return (
    source: ReturnType<typeof TaskSharedActions.updateTask>,
    state: TaskState,
  ): Observable<Action> => {
    const child = state.entities[source.task.id] as Task;
    const parent = state.entities[child.parentId as string] as Task;
    const observe = nativeAutoCloseObservers.get(source);
    if (weeklyEnabled && parent.weeklyPlanning !== undefined) {
      const children = parent.subTaskIds.map((id) => state.entities[id] as Task);
      const accepted = injector
        .get(WeeklyTaskService)
        .executeNativeLifecycle(parent, true, { autoChildren: children })
        .then(() => true);
      // The selected bulk caller, if any, consumes the original capture outcome.
      void accepted.catch(() => undefined);
      observe?.({ parent, confirm: () => accepted });
      return EMPTY;
    }
    const action = TaskSharedActions.updateTask({
      task: { id: parent.id, changes: { isDone: true } },
    });
    if (observe) observe({ parent, confirm: observeAutoCloseCapture(action) });
    return of(action);
  };
};
