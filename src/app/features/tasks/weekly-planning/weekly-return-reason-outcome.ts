import { deepEqual } from '@sp/sync-core';
import { createEquals } from 'typia';
import {
  ActionType,
  extractActionPayload,
  OpType,
  type Operation,
} from '../../../op-log/core/operation.types';
import type { WeeklyBatchIdentity } from './weekly-batch-outcome';
import {
  isValidWeeklyReason,
  type WeeklyOperation,
  type WeeklyReturnNotes,
} from './weekly-task-state';

type ReasonFields = { weeklyReturnNotes: WeeklyReturnNotes };
export type WeeklyReturnReasonOutcome = {
  kind: 'setReturnReason';
  origin: 'manual';
  taskId: string;
  requestId: string;
  assignmentId: string;
  operation: WeeklyOperation;
  acceptedAtUtc: number;
  fields: ReasonFields;
};

const UPDATE_ACTION: string = ActionType.TASK_SHARED_UPDATE;
const isReasonOutcome = createEquals<WeeklyReturnReasonOutcome>();
const isReasonUpdate = createEquals<{ id: string; changes: ReasonFields }>();

export const readReturnReasonOutcome = (
  value: unknown,
): WeeklyReturnReasonOutcome | undefined => {
  if (!isReasonOutcome(value)) return undefined;
  const { taskId, requestId, assignmentId, operation, acceptedAtUtc, fields } = value;
  const notes = Object.entries(fields.weeklyReturnNotes);
  if (notes.length !== 1) throw new Error('Invalid weekly return reason outcome');
  const [key, note] = notes[0];
  if (
    !taskId.trim() ||
    !requestId.trim() ||
    !assignmentId.trim() ||
    !operation.clientId.trim() ||
    !operation.opId.trim() ||
    !Number.isSafeInteger(acceptedAtUtc) ||
    key !== assignmentId ||
    note.noteId !== operation.opId ||
    note.revision.clientId !== operation.clientId ||
    note.revision.opId !== operation.opId ||
    !isSafeGeneration(note.revision.generation ?? 0) ||
    !isValidWeeklyReason(note.reason) ||
    note.reason !== note.reason.trim()
  )
    throw new Error('Invalid weekly return reason outcome');
  return value;
};

export const assertReturnReasonOperation = (
  payload: Record<string, unknown>,
  op: Operation,
  { taskId, operation, acceptedAtUtc, fields }: WeeklyReturnReasonOutcome,
): void => {
  const task = payload['task'];
  if (
    op.opType !== OpType.Update ||
    op.entityType !== 'TASK' ||
    op.entityId !== taskId ||
    (op.entityIds !== undefined && !deepEqual(op.entityIds, [taskId])) ||
    op.id !== operation.opId ||
    op.clientId !== operation.clientId ||
    op.timestamp !== acceptedAtUtc ||
    !isReasonUpdate(task) ||
    task.id !== taskId ||
    !deepEqual(task.changes, fields)
  )
    throw new Error('Invalid weekly return reason operation');
};

export const isReturnReasonUpdate = (actionType: string, payload: object): boolean =>
  actionType === UPDATE_ACTION &&
  'weeklyOutcome' in payload &&
  typeof payload.weeklyOutcome === 'object' &&
  payload.weeklyOutcome !== null &&
  'kind' in payload.weeklyOutcome &&
  payload.weeklyOutcome.kind === 'setReturnReason';

export const readReturnReasonOperation = (
  op: Operation,
): WeeklyReturnReasonOutcome | undefined => {
  const payload = extractActionPayload(op.payload);
  if (!isReturnReasonUpdate(op.actionType, payload)) return undefined;
  const outcome = readReturnReasonOutcome(payload['weeklyOutcome']);
  if (!outcome) throw new Error('Invalid weekly return reason outcome');
  assertReturnReasonOperation(payload, op, outcome);
  return outcome;
};

export const prepareReturnReasonOutcome = (
  {
    taskId,
    assignmentId,
    requestId,
    reason,
  }: Pick<WeeklyReturnReasonOutcome, 'taskId' | 'assignmentId' | 'requestId'> & {
    reason: string;
  },
  previous: WeeklyReturnNotes[string] | undefined,
  { clientId, opId, acceptedAtUtc }: WeeklyBatchIdentity,
): WeeklyReturnReasonOutcome => {
  const generation = (previous?.revision.generation ?? 0) + 1;
  if (!isSafeGeneration(generation))
    throw new Error('Invalid weekly return reason generation');
  const operation = { clientId, opId };
  return {
    kind: 'setReturnReason',
    origin: 'manual',
    taskId,
    assignmentId,
    requestId,
    operation,
    acceptedAtUtc,
    fields: {
      weeklyReturnNotes: {
        [assignmentId]: { noteId: opId, reason, revision: { ...operation, generation } },
      },
    },
  };
};

const isSafeGeneration = (generation: number): boolean =>
  Number.isSafeInteger(generation) && generation > 0;
