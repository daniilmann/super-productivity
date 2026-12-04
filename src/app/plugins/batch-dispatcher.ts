import type { Injector } from '@angular/core';
import type { Store } from '@ngrx/store';
import type { BatchOperation, BatchUpdateRequest } from '@super-productivity/plugin-api';
import { nanoid } from 'nanoid';
import { createIs, misc } from 'typia';
import { selectProjectFeatureState } from '../features/project/store/project.selectors';
import { selectTaskEntities } from '../features/tasks/store/task.selectors';
import {
  assertSameBatchTasks,
  hasWeeklyBatchTransition,
  prepareWeeklyBatch,
  readBatchCompletionTasks,
} from '../features/tasks/weekly-planning/prepare-weekly-batch';
import { assertBatchCreation } from '../features/tasks/weekly-planning/weekly-batch-outcome';
import { WEEKLY_TASK_WRITE_ENABLED } from '../features/tasks/weekly-planning/weekly-task-write-gate';
import { WeeklyTaskService } from '../features/tasks/weekly-planning/weekly-task.service';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';

type BatchAction = ReturnType<typeof TaskSharedActions.batchUpdateForProject>;

const isBatchRequest = createIs<BatchUpdateRequest>();
const pruneBatchRequest = misc.createPrune<BatchUpdateRequest>();
const forbidden = [
  'weeklyPlanning',
  'weeklyReturnNotes',
  'weeklyFieldOrigins',
  'weeklyOutcome',
  'createdTaskIds',
  'createdTaskTimestamp',
  'expectedToken',
  'operation',
  'clientId',
  'opId',
  'requestId',
  'doneOn',
  'wontDoOn',
];

const isPublicObject = (value: object): boolean => !forbidden.some((key) => key in value);

const copyBatchOperation = (op: BatchOperation): BatchOperation => {
  switch (op.type) {
    case 'create':
      return { ...op, data: { ...op.data } };
    case 'update':
      return { ...op, updates: { ...op.updates } };
    default:
      return { ...op };
  }
};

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
      const snapshot = {
        ...value,
        operations: value.operations.map(copyBatchOperation),
      };
      pruneBatchRequest(snapshot);
      return structuredClone(snapshot);
    }
  } catch {
    // Bridge errors must never include the failed value.
  }
  throw new Error('Invalid public project batch');
};

export const batchDispatcher = (
  injector: Injector,
  store: Store,
  request: BatchUpdateRequest,
): ((action: BatchAction) => Promise<void> | undefined) => {
  const writeEnabled = injector.get(WEEKLY_TASK_WRITE_ENABLED);
  const entities = store.selectSignal(selectTaskEntities);
  readBatchCompletionTasks(request.operations, entities(), request.projectId);
  const projects = store.selectSignal(selectProjectFeatureState);
  return (action) => {
    const { operations, projectId } = action;
    const requested = readBatchCompletionTasks(operations, entities(), projectId);
    if (!hasWeeklyBatchTransition(operations, requested)) {
      store.dispatch(action);
      return;
    }
    return injector.get(WeeklyTaskService).accept(
      writeEnabled,
      () => {
        if (
          !Object.hasOwn(projects().entities, projectId) ||
          !projects().entities[projectId]
        ) {
          throw new Error('Weekly batch project is unavailable');
        }
        const live = readBatchCompletionTasks(operations, entities(), projectId);
        assertSameBatchTasks(requested, live);
        assertBatchCreation(
          operations,
          action.createdTaskIds,
          action.createdTaskTimestamp,
        );
        return ({ clientId, opId }, time) => {
          const weeklyOutcome = prepareWeeklyBatch(
            operations,
            live,
            { clientId, opId },
            time,
          );
          if (!weeklyOutcome)
            throw new Error('Weekly batch transition could not be prepared');
          return { ...action, weeklyOutcome };
        };
      },
      (prepared) => {
        store.dispatch(prepared);
      },
    );
  };
};

export const dispatchChunks = async (
  send: (action: BatchAction) => Promise<void> | undefined,
  chunks: BatchOperation[][],
  request: BatchUpdateRequest,
  createdTaskIds: Record<string, string>,
): Promise<void> => {
  const createdTaskTimestamp = Date.now();
  const { projectId } = request;
  for (const operations of chunks) {
    const writing = send(
      TaskSharedActions.batchUpdateForProject({
        projectId,
        operations,
        createdTaskIds,
        createdTaskTimestamp,
      }),
    );
    if (writing) await writing;
  }
};
