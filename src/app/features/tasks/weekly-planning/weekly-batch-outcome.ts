import { deepEqual } from '@sp/sync-core';
import type { BatchOperation } from '@super-productivity/plugin-api';
import { createEquals } from 'typia';
import { ActionType, OpType, type Operation } from '../../../op-log/core/operation.types';
import type { Task, TaskCopy } from '../task.model';
import {
  assertWeeklyBatchTaskProject,
  isTempId,
  projectBatchDeletions,
} from './project-batch-task-ids';
import { mergeWeeklyTaskLww } from './weekly-task-merge';
import {
  compareWeeklyRanks,
  hasUnsupportedWeeklyFormat,
  isKnownWeeklyPlanning,
  type prepareWeeklyTransition,
  type WeeklyOperation,
  type WeeklyPlanning,
} from './weekly-task-state';

type Transition = Extract<
  ReturnType<typeof prepareWeeklyTransition>,
  { ok: true }
>['value'];
export type WeeklyBatchChange = Transition & {
  kind: 'close' | 'reopen';
  origin: 'manual';
  fields: Transition['fields'] & { weeklyPlanning: WeeklyPlanning };
};
export type WeeklyBatchOutcome = Readonly<Record<string, WeeklyBatchChange>>;
export type WeeklyBatchIdentity = WeeklyOperation &
  Pick<WeeklyBatchChange, 'acceptedAtUtc'>;

const isWeeklyBatchChange = createEquals<WeeklyBatchChange>();
const isBatchOperations = createEquals<BatchOperation[]>();
const isCreatedTaskIds = createEquals<Record<string, string>>();
export const WEEKLY_PROJECT_BATCH_ACTION: string =
  ActionType.TASK_SHARED_BATCH_UPDATE_PROJECT;
const WEEKLY_TASK_RESTORE_ACTION: string = ActionType.TASK_SHARED_RESTORE;

export const readWeeklyBatchIdentity = (outcome: unknown): WeeklyBatchIdentity => {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) {
    throw new Error('Invalid weekly batch outcome');
  }
  let identity: WeeklyBatchIdentity | undefined;
  for (const [id, change] of Object.entries(outcome)) {
    if (!isWeeklyBatchChange(change) || !validChange(id, change)) {
      throw new Error('Invalid weekly batch outcome');
    }
    const candidate = { ...change.operation, acceptedAtUtc: change.acceptedAtUtc };
    if (identity && !deepEqual(identity, candidate)) {
      throw new Error('Inconsistent weekly batch identity');
    }
    identity = candidate;
  }
  if (!identity) throw new Error('Empty weekly batch outcome');
  return identity;
};

const matchesCutoff = ({
  cutoff,
  expectedToken,
  fields: { weeklyPlanning },
}: WeeklyBatchChange): boolean =>
  weeklyPlanning.revision.cutoff === cutoff &&
  (cutoff === 'none') ===
    (expectedToken.native[0] || expectedToken.assignmentId === null) &&
  (cutoff !== 'atOrAfter' || weeklyPlanning.lastReturn !== undefined);

const validChange = (id: string, change: WeeklyBatchChange): boolean => {
  const { fields, operation, acceptedAtUtc, expectedToken } = change;
  const { revision, assignment, cancellation } = fields.weeklyPlanning;
  return (
    id.trim().length > 0 &&
    change.taskId === id &&
    expectedToken.taskId === id &&
    expectedToken.location === 'active' &&
    change.requestId === operation.opId &&
    change.extinguishedAssignmentId === expectedToken.assignmentId &&
    operation.clientId.trim().length > 0 &&
    operation.opId.trim().length > 0 &&
    Number.isSafeInteger(acceptedAtUtc) &&
    deepEqual(revision.origin, operation) &&
    deepEqual(revision.rank.idM, operation) &&
    Number.isSafeInteger(revision.rank.m) &&
    revision.rank.m > 0 &&
    revision.rank.m === (expectedToken.revision?.rank.m ?? 0) + 1 &&
    revision.rank.a === 0 &&
    revision.rank.idA === null &&
    revision.acceptedAtUtc === acceptedAtUtc &&
    matchesCutoff(change) &&
    assignment === undefined &&
    cancellation === undefined &&
    expectedToken.native[0] !== fields.isDone &&
    fields.isDone === (change.kind === 'close') &&
    fields.doneOn === (fields.isDone ? acceptedAtUtc : null) &&
    fields.wontDoOn === null
  );
};

export const assertBatchCreation = (
  operations: readonly BatchOperation[],
  ids: unknown,
  timestamp: unknown,
): void => {
  if (!Number.isSafeInteger(timestamp) || Array.isArray(ids) || !isCreatedTaskIds(ids)) {
    throw new Error('Weekly batch: invalidCreation');
  }
  const reserved = Object.values(ids);
  if (reserved.some((id) => !id.trim()) || new Set(reserved).size !== reserved.length) {
    throw new Error('Weekly batch: invalidCreation');
  }

  const creates = new Set<string>();
  const isReserved = (id: string): boolean =>
    Object.prototype.propertyIsEnumerable.call(ids, id);
  const assertReference = (id: string | null | undefined): void => {
    if (id && isTempId(id) && !isReserved(id)) {
      throw new Error('Weekly batch: invalidCreation');
    }
  };
  for (const entry of operations) {
    switch (entry.type) {
      // Create parents can be literal IDs even when they have a temp prefix.
      case 'create':
        if (
          !entry.tempId.trim() ||
          creates.has(entry.tempId) ||
          !isReserved(entry.tempId)
        ) {
          throw new Error('Weekly batch: invalidCreation');
        }
        creates.add(entry.tempId);
        break;
      case 'update':
        assertReference(entry.updates.parentId);
        entry.updates.subTaskIds?.forEach(assertReference);
        break;
      case 'reorder':
        entry.taskIds.forEach(assertReference);
        break;
    }
  }
};

const matchesCompletion = (
  change: WeeklyBatchChange,
  completion: readonly boolean[],
): boolean => {
  const { expectedToken, operation, acceptedAtUtc, fields } = change;
  const previous = expectedToken.revision;
  if (completion.at(-1) !== fields.isDone) return false;
  if (!previous || !deepEqual(previous.origin, operation)) {
    // At most an initial no-op and one actual transition.
    return completion.length <= 2 && !deepEqual(previous?.rank.idM, operation);
  }
  // Consecutive duplicates in the request are not transitions. A same-op
  // token needs an opposite run and the native result that run would stamp.
  return (
    completion.length >= 2 &&
    deepEqual(previous.rank.idM, operation) &&
    previous.rank.m >= Math.max(1, completion.length - 2) &&
    previous.rank.a === 0 &&
    previous.rank.idA === null &&
    previous.acceptedAtUtc === acceptedAtUtc &&
    (previous.cutoff === 'none' || (expectedToken.native[0] && completion.length <= 3)) &&
    expectedToken.assignmentId === null &&
    expectedToken.native[1] === (expectedToken.native[0] ? acceptedAtUtc : null) &&
    expectedToken.native[2] === null
  );
};

const readBatchCompletions = (
  operations: readonly BatchOperation[],
): ReadonlyMap<string, readonly boolean[]> => {
  const completionByTask = new Map<string, boolean[]>();
  for (const entry of operations) {
    if (entry.type === 'update' && entry.updates.isDone !== undefined) {
      const completion = completionByTask.get(entry.taskId) ?? [];
      if (completion.at(-1) !== entry.updates.isDone)
        completion.push(entry.updates.isDone);
      completionByTask.set(entry.taskId, completion);
    }
  }
  return completionByTask;
};

export const assertWeeklyBatchOperation = (
  actionType: string,
  payload: Record<string, unknown> | undefined,
  op: Operation,
): void => {
  if (!payload || !Object.hasOwn(payload, 'weeklyOutcome')) return;
  // Accepted restores carry a RestorePlan checked by the restore replay pass.
  if (
    actionType === WEEKLY_TASK_RESTORE_ACTION &&
    op.opType === OpType.Update &&
    op.entityType === 'TASK'
  ) {
    return;
  }
  const identity = readWeeklyBatchIdentity(payload['weeklyOutcome']);
  const operations = payload['operations'];
  if (
    actionType !== WEEKLY_PROJECT_BATCH_ACTION ||
    op.opType !== OpType.Batch ||
    op.entityType !== 'PROJECT' ||
    !op.entityId?.trim() ||
    payload['projectId'] !== op.entityId ||
    (op.entityIds !== undefined && !deepEqual(op.entityIds, [op.entityId])) ||
    identity.opId !== op.id ||
    identity.clientId !== op.clientId ||
    identity.acceptedAtUtc !== op.timestamp ||
    !isBatchOperations(operations)
  ) {
    throw new Error('Invalid weekly batch operation');
  }
  assertBatchCreation(
    operations,
    payload['createdTaskIds'],
    payload['createdTaskTimestamp'],
  );

  const completionByTask = readBatchCompletions(operations);
  const outcome = payload['weeklyOutcome'] as WeeklyBatchOutcome;
  for (const [id, change] of Object.entries(outcome)) {
    if (!matchesCompletion(change, completionByTask.get(id) ?? [])) {
      throw new Error('Weekly batch outcome has no matching update');
    }
  }
};

type Batch = {
  projectId: string;
  operations: readonly BatchOperation[];
  createdTaskIds: Record<string, string>;
  createdTaskTimestamp?: number;
  weeklyOutcome?: WeeklyBatchOutcome;
};

type PendingWeeklyChanges = Map<
  string,
  { remaining: number; previous?: boolean; fields?: Partial<Task> }
>;

const classifyWeeklyChange = (
  task: Task,
  outcome: WeeklyBatchChange,
): 'newer' | 'older' | 'repeat' => {
  if (hasUnsupportedWeeklyFormat(task))
    throw new Error('Weekly batch: unsupportedFormat');
  const current = task.weeklyPlanning;
  if (!isKnownWeeklyPlanning(current)) return 'newer';
  const order = compareWeeklyRanks(
    outcome.fields.weeklyPlanning.revision.rank,
    current.revision.rank,
  );
  if (order > 0) return 'newer';
  if (order < 0) return 'older';
  const merged = mergeWeeklyTaskLww(task, weeklyBatchFields(task, outcome), 'patch');
  if ('error' in merged) throw new Error(`Weekly batch: ${merged.error}`);
  return 'repeat';
};

const preflightWeeklyChanges = (
  batch: Batch,
  entities: Readonly<Record<string, Task | undefined>>,
  deletions: readonly string[],
): PendingWeeklyChanges | undefined => {
  const { weeklyOutcome, operations, projectId, createdTaskIds, createdTaskTimestamp } =
    batch;
  if (!weeklyOutcome) return undefined;
  assertBatchCreation(operations, createdTaskIds, createdTaskTimestamp);
  const deleted = new Set(deletions);
  const pending: PendingWeeklyChanges = new Map();
  const completions = readBatchCompletions(operations);
  for (const id of completions.keys()) {
    const task = Object.hasOwn(entities, id) ? entities[id] : undefined;
    if (task?.weeklyPlanning !== undefined) assertWeeklyBatchTaskProject(task, projectId);
  }
  for (const [id, outcome] of Object.entries(weeklyOutcome)) {
    const task = Object.hasOwn(entities, id) ? entities[id] : undefined;
    if (!task || deleted.has(id)) throw new Error('Weekly batch: unavailableTask');
    assertWeeklyBatchTaskProject(task, projectId);
    const completion = completions.get(id);
    if (!completion || !matchesCompletion(outcome, completion)) {
      throw new Error('Weekly batch: unmatchedCompletion');
    }
    pending.set(id, {
      remaining: completion.length,
      fields:
        classifyWeeklyChange(task, outcome) === 'newer'
          ? weeklyBatchFields(task, outcome)
          : undefined,
    });
  }
  return pending;
};

export const preflight = (
  batch: Batch,
  entities: Readonly<Record<string, Task | undefined>>,
): { taskIdsToDelete: string[]; weeklyChanges: PendingWeeklyChanges | undefined } => {
  const taskIdsToDelete = projectBatchDeletions(batch.operations, entities);
  return {
    taskIdsToDelete,
    weeklyChanges: preflightWeeklyChanges(batch, entities, taskIdsToDelete),
  };
};

/** Applies a captured lifecycle group while keeping unrelated updates in the batch. */
export const applyWeeklyBatchChange = (
  task: Task,
  changes: Partial<TaskCopy>,
  pending: PendingWeeklyChanges | undefined,
): void => {
  const isDone = changes.isDone;
  if (isDone === undefined) return;
  const captured = pending?.get(task.id);
  if (captured || task.weeklyPlanning !== undefined) delete changes.isDone;
  if (captured && captured.previous !== isDone) {
    captured.previous = isDone;
    if (--captured.remaining === 0 && captured.fields)
      Object.assign(changes, captured.fields);
  }
};

export const weeklyBatchFields = (
  task: Task,
  { fields }: WeeklyBatchChange,
): Partial<Task> => {
  const { doneDate, ...otherOrigins } = task.weeklyFieldOrigins ?? {};
  return {
    ...fields,
    doneOn: fields.doneOn ?? undefined,
    wontDoOn: fields.wontDoOn ?? undefined,
    ...(doneDate && {
      weeklyFieldOrigins: Object.keys(otherOrigins).length ? otherOrigins : undefined,
    }),
  };
};
