import { deepEqual } from '@sp/sync-core';
import type { BatchOperation } from '@super-productivity/plugin-api';
import { createEquals } from 'typia';
import { ActionType, OpType, type Operation } from '../../../op-log/core/operation.types';
import type { Task, TaskCopy } from '../task.model';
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
export const WEEKLY_PROJECT_BATCH_ACTION: string =
  ActionType.TASK_SHARED_BATCH_UPDATE_PROJECT;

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

const validChange = (id: string, change: WeeklyBatchChange): boolean => {
  const { fields, operation, acceptedAtUtc, cutoff, expectedToken } = change;
  const { revision, assignment, cancellation } = fields.weeklyPlanning;
  return (
    id.trim().length > 0 &&
    change.taskId === id &&
    expectedToken.taskId === id &&
    expectedToken.location === 'active' &&
    change.requestId.trim().length > 0 &&
    change.extinguishedAssignmentId === expectedToken.assignmentId &&
    operation.clientId.trim().length > 0 &&
    operation.opId.trim().length > 0 &&
    Number.isSafeInteger(acceptedAtUtc) &&
    deepEqual(revision.origin, operation) &&
    deepEqual(revision.rank.idM, operation) &&
    Number.isSafeInteger(revision.rank.m) &&
    revision.rank.m === (expectedToken.revision?.rank.m ?? 0) + 1 &&
    revision.rank.a === 0 &&
    revision.rank.idA === null &&
    revision.acceptedAtUtc === acceptedAtUtc &&
    revision.cutoff === cutoff &&
    assignment === undefined &&
    cancellation === undefined &&
    expectedToken.native[0] !== fields.isDone &&
    fields.isDone === (change.kind === 'close') &&
    fields.doneOn === (fields.isDone ? acceptedAtUtc : null) &&
    fields.wontDoOn === null
  );
};

export const assertWeeklyBatchOperation = (
  actionType: string,
  payload: Record<string, unknown> | undefined,
  op: Operation,
): void => {
  if (!payload || !Object.hasOwn(payload, 'weeklyOutcome')) return;
  const identity = readWeeklyBatchIdentity(payload['weeklyOutcome']);
  const operations = payload['operations'];
  if (
    actionType !== WEEKLY_PROJECT_BATCH_ACTION ||
    op.opType !== OpType.Batch ||
    op.entityType !== 'PROJECT' ||
    payload['projectId'] !== op.entityId ||
    identity.opId !== op.id ||
    identity.clientId !== op.clientId ||
    identity.acceptedAtUtc !== op.timestamp ||
    !isBatchOperations(operations)
  ) {
    throw new Error('Invalid weekly batch operation');
  }

  const completionByTask = new Map<string, boolean>();
  for (const entry of operations) {
    if (entry.type === 'update' && entry.updates.isDone !== undefined) {
      completionByTask.set(entry.taskId, entry.updates.isDone);
    }
  }
  const outcome = payload['weeklyOutcome'] as WeeklyBatchOutcome;
  for (const [id, { fields }] of Object.entries(outcome)) {
    if (completionByTask.get(id) !== fields.isDone) {
      throw new Error('Weekly batch outcome has no matching update');
    }
  }
};

/** Applies a captured lifecycle group while keeping unrelated updates in the batch. */
export const applyWeeklyBatchChange = (
  task: Task,
  changes: Partial<TaskCopy>,
  outcomes: WeeklyBatchOutcome | undefined,
): void => {
  if (changes.isDone === undefined) return;
  const outcome =
    outcomes && Object.hasOwn(outcomes, task.id) ? outcomes[task.id] : undefined;
  if (!outcome) {
    if (task.weeklyPlanning !== undefined) delete changes.isDone;
    return;
  }
  const current = task.weeklyPlanning;
  const incoming = outcome.fields.weeklyPlanning;
  if (
    hasUnsupportedWeeklyFormat(task) ||
    (isKnownWeeklyPlanning(current) &&
      compareWeeklyRanks(incoming.revision.rank, current.revision.rank) <= 0)
  ) {
    delete changes.isDone;
    return;
  }
  Object.assign(changes, weeklyBatchFields(task, outcome));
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
