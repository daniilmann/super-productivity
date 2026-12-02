import { inject, Injector } from '@angular/core';
import { Store } from '@ngrx/store';
import { SnackService } from '../../../core/snack/snack.service';
import { ClientIdService } from '../../../core/util/client-id.service';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import { T } from '../../../t.const';
import { unique } from '../../../util/unique';
import { uuidv7 } from '../../../util/uuid-v7';
import { getTaskPriority } from '../task-priority.const';
import type { Task } from '../task.model';
import { preparePriorityOutcome } from './weekly-priority-outcome';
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

  const capturePriority = async (
    id: string,
    changes: Partial<Task>,
    skipSyntax: boolean,
  ): Promise<boolean> => {
    const clients = injector.get(ClientIdService);
    try {
      const clientId =
        (await clients.loadCommittedClientId()) ??
        (await clients.getOrGenerateClientId());
      const entities = readTasks();
      const task = entities[id];
      if (!task || hasUnsupportedWeeklyFormat(task)) throw new Error('staleTask');
      const acceptedAtUtc = Date.now();
      const weeklyOutcome = preparePriorityOutcome(
        task,
        getTaskPriority(changes.priority),
        {
          clientId,
          opId: uuidv7(),
          acceptedAtUtc,
        },
      );
      const captured = {
        ...changes,
        ...(changes.isDone === true &&
          changes.doneOn === undefined && { doneOn: acceptedAtUtc }),
        ...weeklyOutcome.fields,
      };
      store.dispatch(
        TaskSharedActions.updateTask({
          ...taskUpdate(id, captured, skipSyntax, entities),
          weeklyOutcome,
        }),
      );
      return true;
    } catch {
      injector
        .get(SnackService)
        .open({ type: 'ERROR', msg: T.GLOBAL_SNACK.ACTION_REJECTED });
      return false;
    }
  };

  return (id, changes, skipSyntax) => {
    const entities = readTasks();
    const task = entities[id];
    const isWholeTask = Object.hasOwn(changes, 'id');
    if (
      task &&
      !hasUnsupportedWeeklyFormat(task) &&
      changes.priority !== undefined &&
      Object.hasOwn(changes, 'priority') &&
      !isWholeTask
    ) {
      return capturePriority(id, { ...changes }, skipSyntax);
    }
    const patch = isWholeTask ? withoutPriority(changes) : changes;
    store.dispatch(
      TaskSharedActions.updateTask(taskUpdate(id, patch, skipSyntax, entities)),
    );
    return undefined;
  };
};
