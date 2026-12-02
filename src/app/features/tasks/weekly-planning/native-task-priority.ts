import { inject, Injector } from '@angular/core';
import { Store } from '@ngrx/store';
import { SnackService } from '../../../core/snack/snack.service';
import { ClientIdService } from '../../../core/util/client-id.service';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import { T } from '../../../t.const';
import { unique } from '../../../util/unique';
import { updateTaskUi } from '../store/task.actions';
import { getTaskPriority } from '../task-priority.const';
import type { Task } from '../task.model';
import {
  createNativePriorityCapture,
  loadNativePriorityClient,
  needsNativeTaskConfirmation,
  type PendingPriority,
} from './native-priority-capture';
import { hasUnsupportedWeeklyFormat } from './weekly-task-state';

type Update = Parameters<typeof TaskSharedActions.updateTask>[0];
type UpdateTask = (
  id: string,
  changes: Partial<Task>,
  skipSyntax: boolean,
) => Promise<boolean> | undefined;
export type ActiveTasks = Readonly<Record<string, Task | undefined>>;

const withoutPriority = (changes: Partial<Task>): Partial<Task> => {
  const patch = { ...changes };
  delete patch.priority;
  delete patch.weeklyFieldOrigins;
  return patch;
};

const taskUpdate = (
  id: string,
  changes: Partial<Task>,
  skipSyntax: boolean,
  entities: ActiveTasks,
): Update => {
  const task = entities[id];
  const projectMoveSubTaskIds =
    Object.hasOwn(changes, 'projectId') && task && !task.parentId
      ? unique([
          ...task.subTaskIds,
          ...Object.values(entities)
            .filter((candidate): candidate is Task => candidate?.parentId === id)
            .map((subTask) => subTask.id),
        ])
      : undefined;
  return {
    task: { id, changes },
    ...(projectMoveSubTaskIds !== undefined && { projectMoveSubTaskIds }),
    ...(skipSyntax && { isIgnoreShortSyntax: true }),
  };
};

export const injectNativeTaskUpdate = (readTasks: () => ActiveTasks): UpdateTask => {
  const store = inject(Store);
  const injector = inject(Injector);
  const pending = new Map<string, PendingPriority>();

  const reject = (): false => {
    injector
      .get(SnackService)
      .open({ type: 'ERROR', msg: T.GLOBAL_SNACK.ACTION_REJECTED });
    return false;
  };

  const dispatchPriority = (
    task: Task,
    changes: Partial<Task>,
    skipSyntax: boolean,
    clientId?: string,
  ): Promise<boolean> => {
    const capture = createNativePriorityCapture(
      task,
      getTaskPriority(changes.priority),
      clientId,
      pending,
      () => readTasks()[task.id],
      (fields) => {
        const projection = updateTaskUi({ task: { id: task.id, changes: fields } });
        store.dispatch({
          ...projection,
          meta: { ...projection.meta, isPersistent: false },
        });
      },
    );
    const action = TaskSharedActions.updateTask({
      ...taskUpdate(
        task.id,
        {
          ...withoutPriority(changes),
          ...(changes.isDone === true &&
            changes.doneOn === undefined && { doneOn: capture.timestamp }),
          ...capture.outcome?.fields,
        },
        skipSyntax,
        readTasks(),
      ),
      ...(capture.outcome && { weeklyOutcome: capture.outcome }),
    });
    capture.bind(action);
    store.dispatch(action);
    return capture.committed;
  };

  return (id, changes, skipSyntax) => {
    const entities = readTasks();
    const task = entities[id];
    const isWholeTask = Object.hasOwn(changes, 'id');
    if (
      changes.priority !== undefined &&
      Object.hasOwn(changes, 'priority') &&
      !isWholeTask
    ) {
      if (needsNativeTaskConfirmation(changes)) {
        const patch = { ...changes };
        return loadNativePriorityClient(injector.get(ClientIdService)).then(
          (clientId) => {
            const current = readTasks()[id];
            return task &&
              current?.created === task.created &&
              !hasUnsupportedWeeklyFormat(current)
              ? dispatchPriority(current, patch, skipSyntax, clientId)
              : reject();
          },
          reject,
        );
      }
      if (task && !hasUnsupportedWeeklyFormat(task)) {
        const candidate = injector.get(ClientIdService).cachedClientId ?? undefined;
        void dispatchPriority(task, changes, skipSyntax, candidate);
        return undefined;
      }
    }
    const patch = isWholeTask ? withoutPriority(changes) : changes;
    store.dispatch(
      TaskSharedActions.updateTask(taskUpdate(id, patch, skipSyntax, entities)),
    );
    return undefined;
  };
};
