import type { BatchOperation } from '@super-productivity/plugin-api';
import { deepEqual } from '@sp/sync-core';
import type { Task } from '../task.model';
import {
  weeklyBatchFields,
  type WeeklyBatchChange,
  type WeeklyBatchOutcome,
} from './weekly-batch-outcome';
import {
  getWeeklyToken,
  isKnownWeeklyPlanning,
  prepareWeeklyTransition,
  type WeeklyOperation,
  type WeeklyTime,
} from './weekly-task-state';

type TaskEntities = Readonly<Record<string, Task | undefined>>;

export const readBatchCompletionTasks = (
  operations: readonly BatchOperation[],
  entities: TaskEntities,
): Map<string, Task | undefined> => {
  const tasks = new Map<string, Task | undefined>();
  for (const op of operations) {
    if (op.type === 'update' && op.updates.isDone !== undefined) {
      tasks.set(
        op.taskId,
        Object.hasOwn(entities, op.taskId) ? entities[op.taskId] : undefined,
      );
    }
  }
  return tasks;
};

export const hasWeeklyBatchTransition = (
  operations: readonly BatchOperation[],
  tasks: ReadonlyMap<string, Task | undefined>,
): boolean =>
  operations.some((op) => {
    if (op.type !== 'update' || op.updates.isDone === undefined) return false;
    const task = tasks.get(op.taskId);
    return task?.weeklyPlanning !== undefined && task.isDone !== op.updates.isDone;
  });

const precondition = (task: Task | undefined): object | undefined =>
  task && {
    token: getWeeklyToken(task, 'active'),
    planning: task.weeklyPlanning,
    projectId: task.projectId,
    parentId: task.parentId,
  };

export const assertSameBatchTasks = (
  requested: ReadonlyMap<string, Task | undefined>,
  live: ReadonlyMap<string, Task | undefined>,
): void => {
  for (const [id, task] of requested) {
    if (!deepEqual(precondition(task), precondition(live.get(id)))) {
      throw new Error('Weekly batch task changed before dispatch');
    }
  }
};

export const prepareWeeklyBatch = (
  operations: readonly BatchOperation[],
  tasks: Map<string, Task | undefined>,
  operation: WeeklyOperation,
  time: WeeklyTime,
): WeeklyBatchOutcome => {
  const outcomes = new Map<string, WeeklyBatchChange>();
  for (const op of operations) {
    if (op.type !== 'update' || op.updates.isDone === undefined) continue;
    const task = tasks.get(op.taskId);
    if (task?.weeklyPlanning === undefined || task.isDone === op.updates.isDone) {
      continue;
    }
    const kind = op.updates.isDone ? 'close' : 'reopen';
    const result = prepareWeeklyTransition(
      task,
      { kind },
      {
        operation,
        requestId: operation.opId,
        kind: 'manual',
        expectedToken: getWeeklyToken(task, 'active'),
        time,
      },
    );
    if (!result.ok || !isKnownWeeklyPlanning(result.value.fields.weeklyPlanning)) {
      throw new Error('Weekly batch transition could not be prepared');
    }
    const fields = {
      ...result.value.fields,
      weeklyPlanning: result.value.fields.weeklyPlanning,
    };
    const outcome: WeeklyBatchChange = {
      ...result.value,
      fields,
      kind,
      origin: 'manual',
    };
    tasks.set(task.id, { ...task, ...weeklyBatchFields(task, outcome) });
    outcomes.set(task.id, outcome);
  }
  return Object.fromEntries(outcomes);
};
