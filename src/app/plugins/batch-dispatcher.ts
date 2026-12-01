import type { Injector } from '@angular/core';
import type { Store } from '@ngrx/store';
import type { BatchOperation, BatchUpdateRequest } from '@super-productivity/plugin-api';
import { nanoid } from 'nanoid';
import { createEquals } from 'typia';
import { selectProjectFeatureState } from '../features/project/store/project.selectors';
import { selectTaskEntities } from '../features/tasks/store/task.selectors';
import {
  assertSameBatchTasks,
  hasWeeklyBatchTransition,
  prepareWeeklyBatch,
  readBatchCompletionTasks,
} from '../features/tasks/weekly-planning/prepare-weekly-batch';
import { WEEKLY_TASK_WRITE_ENABLED } from '../features/tasks/weekly-planning/weekly-task-write-gate';
import { WeeklyTaskService } from '../features/tasks/weekly-planning/weekly-task.service';
import type { TaskSharedActions } from '../root-store/meta/task-shared.actions';

type BatchAction = ReturnType<typeof TaskSharedActions.batchUpdateForProject>;

const isBatchRequest = createEquals<BatchUpdateRequest>();
const forbidden = [
  'weeklyPlanning',
  'weeklyReturnNotes',
  'weeklyFieldOrigins',
  'weeklyOutcome',
  'expectedToken',
  'operation',
  'clientId',
  'opId',
  'requestId',
  'doneOn',
  'wontDoOn',
];

const isPublicObject = (value: object): boolean => !forbidden.some((key) => key in value);

export const generateBatchTaskIds = (
  operations: readonly BatchOperation[],
): Record<string, string> =>
  Object.fromEntries(
    operations.flatMap((op) => (op.type === 'create' ? [[op.tempId, nanoid()]] : [])),
  );

export const readPublicBatchRequest = (value: unknown): BatchUpdateRequest => {
  try {
    if (
      isBatchRequest(value) &&
      isPublicObject(value) &&
      value.operations.every(
        (op) =>
          isPublicObject(op) &&
          (op.type !== 'create' || isPublicObject(op.data)) &&
          (op.type !== 'update' || isPublicObject(op.updates)),
      )
    ) {
      const snapshot: unknown = structuredClone(value);
      if (isBatchRequest(snapshot)) return snapshot;
    }
  } catch {
    // Bridge errors must never include the failed value.
  }
  throw new Error('Invalid public project batch');
};

export const batchDispatcher = (
  injector: Injector,
  store: Store,
): ((action: BatchAction) => Promise<void> | undefined) => {
  const writeEnabled = injector.get(WEEKLY_TASK_WRITE_ENABLED);
  const entities = store.selectSignal(selectTaskEntities);
  const projects = store.selectSignal(selectProjectFeatureState);
  return (action) => {
    const { operations, projectId } = action;
    const requested = readBatchCompletionTasks(operations, entities());
    if (!hasWeeklyBatchTransition(operations, requested)) {
      store.dispatch(action);
      return;
    }
    return injector.get(WeeklyTaskService).accept(
      writeEnabled,
      ({ clientId, opId }, time) => {
        if (
          !Object.hasOwn(projects().entities, projectId) ||
          !projects().entities[projectId]
        ) {
          throw new Error('Weekly batch project is unavailable');
        }
        const live = readBatchCompletionTasks(operations, entities());
        assertSameBatchTasks(requested, live);
        return {
          ...action,
          weeklyOutcome: prepareWeeklyBatch(operations, live, { clientId, opId }, time),
        };
      },
      (prepared) => {
        store.dispatch(prepared);
      },
    );
  };
};
