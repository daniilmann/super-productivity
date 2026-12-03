import { deepEqual } from '@sp/sync-core';
import { createEquals } from 'typia';
import { ActionType, OpType, type Operation } from '../../../op-log/core/operation.types';
import type { Task } from '../task.model';
import {
  assertPriorityOperation,
  readPriorityOutcome,
  type WeeklyPriorityOutcome,
} from './weekly-priority-outcome';
import {
  assertReturnReasonOperation,
  readReturnReasonOutcome,
  type WeeklyReturnReasonOutcome,
} from './weekly-return-reason-outcome';
import { mergeNotes, mergeWeeklyTaskLww } from './weekly-task-merge';
import {
  doneDateChanges,
  getDoneDateOrigin,
  terminalDatePair,
  type WeeklyDoneDateOrigin,
} from './weekly-task-done-date';
import {
  isKnownWeeklyPlanning,
  type ActiveWeeklyIntent,
  type prepareWeeklyTransition,
  type WeeklyPlanning,
} from './weekly-task-state';

type Transition = Extract<
  ReturnType<typeof prepareWeeklyTransition>,
  { ok: true }
>['value'];

export type WeeklyLifecycleOutcome = Transition & {
  kind: ActiveWeeklyIntent['kind'];
  fields: Transition['fields'] & { weeklyPlanning: WeeklyPlanning };
  reminderCleanup?: { remindAt: boolean; deadlineRemindAt: boolean };
};

export type WeeklyDoneDateOutcome = Pick<
  Transition,
  'taskId' | 'operation' | 'acceptedAtUtc'
> & {
  kind: 'editDoneOn';
  origin: 'manual';
  fields: { weeklyFieldOrigins: { doneDate: WeeklyDoneDateOrigin } };
};

export type WeeklyActiveOutcome =
  | WeeklyLifecycleOutcome
  | WeeklyDoneDateOutcome
  | WeeklyPriorityOutcome
  | WeeklyReturnReasonOutcome;
export type ReceiptedWeeklyOutcome = Extract<WeeklyActiveOutcome, { requestId: string }>;

export const isReceiptedWeeklyOutcome = (
  outcome: WeeklyActiveOutcome | undefined,
): outcome is ReceiptedWeeklyOutcome => outcome !== undefined && 'requestId' in outcome;

type ActiveSaveOutcome = Exclude<ReceiptedWeeklyOutcome, WeeklyReturnReasonOutcome>;

export const compareWeeklyActiveSave = (
  outcome: ActiveSaveOutcome,
  task: Pick<
    Partial<Task>,
    | 'weeklyPlanning'
    | 'priority'
    | 'weeklyFieldOrigins'
    | 'isDone'
    | 'doneOn'
    | 'wontDoOn'
  >,
): 'current' | 'superseded' | 'unknown' => {
  if (task.weeklyPlanning && !isKnownWeeklyPlanning(task.weeklyPlanning))
    return 'unknown';
  const { kind, fields } = outcome;
  const matches =
    kind === 'setPriority'
      ? task.priority === fields.priority &&
        deepEqual(task.weeklyFieldOrigins?.priority, fields.weeklyFieldOrigins.priority)
      : task.isDone === fields.isDone &&
        (task.doneOn ?? null) === fields.doneOn &&
        (task.wontDoOn ?? null) === fields.wontDoOn &&
        deepEqual(task.weeklyPlanning, fields.weeklyPlanning);
  return matches ? 'current' : 'superseded';
};

type NativeChanges = Pick<Task, 'isDone' | 'doneOn' | 'wontDoOn'>;
export const WEEKLY_ACTIVE_TASK_UPDATE_ACTION: string = ActionType.TASK_SHARED_UPDATE;

export const activeLifecycleChanges = ({
  isDone,
  doneOn,
  wontDoOn,
}: WeeklyLifecycleOutcome['fields']): NativeChanges => ({
  isDone,
  ...(doneOn !== null && { doneOn }),
  ...(wontDoOn !== null && { wontDoOn }),
});

const isWeeklyLifecycleOutcome = createEquals<WeeklyLifecycleOutcome>();
const isWeeklyDoneDateOutcome = createEquals<WeeklyDoneDateOutcome>();
const isNativeUpdate = createEquals<{ id: string; changes: Partial<NativeChanges> }>();

const validTransition = (outcome: WeeklyLifecycleOutcome): boolean => {
  const { kind, fields, acceptedAtUtc, expectedToken, operation, cutoff } = outcome;
  const { revision, assignment, cancellation, lastAdjustment, lastReturn } =
    fields.weeklyPlanning;
  const isDone = kind === 'close' || kind === 'cancel';
  return (
    expectedToken.native[0] === (kind === 'reopen') &&
    fields.isDone === isDone &&
    (outcome.reminderCleanup === undefined || isDone) &&
    fields.doneOn === (isDone ? acceptedAtUtc : null) &&
    fields.wontDoOn === (kind === 'cancel' ? acceptedAtUtc : null) &&
    (kind === 'plan' ? assignment?.assignmentId === operation.opId : !assignment) &&
    (kind === 'cancel' ? cancellation?.transitionId === operation.opId : !cancellation) &&
    (kind !== 'unplan' || lastAdjustment?.transitionId === operation.opId) &&
    (cutoff === 'none') ===
      (expectedToken.native[0] || expectedToken.assignmentId === null) &&
    (cutoff !== 'atOrAfter' || lastReturn !== undefined) &&
    revision.cutoff === cutoff
  );
};

const validRevision = ({
  kind,
  origin,
  operation,
  expectedToken,
  fields,
}: WeeklyLifecycleOutcome): boolean => {
  const { rank } = fields.weeklyPlanning.revision;
  const before = expectedToken.revision?.rank;
  if (!Number.isSafeInteger(rank.m) || !Number.isSafeInteger(rank.a)) return false;
  if (origin === 'auto') {
    return (
      kind === 'close' &&
      rank.m === (before?.m ?? 0) &&
      deepEqual(rank.idM, before?.idM ?? null) &&
      rank.a === (before?.a ?? 0) + 1 &&
      deepEqual(rank.idA, operation)
    );
  }
  return (
    deepEqual(rank.idM, operation) &&
    rank.m === (before?.m ?? 0) + 1 &&
    rank.a === 0 &&
    rank.idA === null
  );
};

export const readWeeklyActiveOutcome = (value: unknown): WeeklyLifecycleOutcome => {
  if (!isWeeklyLifecycleOutcome(value)) throw new Error('Invalid weekly task outcome');
  const {
    taskId,
    requestId,
    expectedToken,
    operation,
    acceptedAtUtc,
    extinguishedAssignmentId,
    fields: { weeklyPlanning },
  } = value;
  const { revision } = weeklyPlanning;
  if (
    !taskId.trim() ||
    !requestId ||
    expectedToken.taskId !== taskId ||
    expectedToken.location !== 'active' ||
    extinguishedAssignmentId !== expectedToken.assignmentId ||
    !operation.clientId.trim() ||
    !operation.opId.trim() ||
    !Number.isSafeInteger(acceptedAtUtc) ||
    revision.acceptedAtUtc !== acceptedAtUtc ||
    !deepEqual(revision.origin, operation) ||
    !validRevision(value) ||
    !validTransition(value)
  ) {
    throw new Error('Invalid weekly task outcome');
  }
  return value;
};

export const readWeeklyTaskUpdateOutcome = (value: unknown): WeeklyActiveOutcome => {
  const priority = readPriorityOutcome(value);
  if (priority) return priority;
  const reason = readReturnReasonOutcome(value);
  if (reason) return reason;
  if (!isWeeklyDoneDateOutcome(value)) return readWeeklyActiveOutcome(value);
  const { taskId, operation, acceptedAtUtc, fields } = value;
  const { doneDate } = fields.weeklyFieldOrigins;
  const { original, accepted, revision, edit, sequence } = doneDate;
  const cancelled = original.wontDoOn !== null;
  if (
    !taskId.trim() ||
    taskId !== doneDate.taskId ||
    !operation.clientId.trim() ||
    !operation.opId.trim() ||
    !deepEqual(operation, edit) ||
    !Number.isSafeInteger(acceptedAtUtc) ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1 ||
    !Number.isSafeInteger(revision.acceptedAtUtc) ||
    !deepEqual(original, terminalDatePair(revision.acceptedAtUtc, cancelled)) ||
    accepted.doneOn === null ||
    !Number.isSafeInteger(accepted.doneOn) ||
    !deepEqual(accepted, terminalDatePair(accepted.doneOn, cancelled))
  ) {
    throw new Error('Invalid weekly task date outcome');
  }
  return value;
};

export const assertWeeklyActiveOperation = (
  actionType: string,
  payload: Record<string, unknown> | undefined,
  op: Operation,
): WeeklyActiveOutcome | undefined => {
  if (
    actionType !== WEEKLY_ACTIVE_TASK_UPDATE_ACTION ||
    !payload ||
    !Object.hasOwn(payload, 'weeklyOutcome')
  ) {
    return undefined;
  }
  const outcome = readWeeklyTaskUpdateOutcome(payload['weeklyOutcome']);
  if (outcome.kind === 'setPriority') {
    assertPriorityOperation(payload, op, outcome);
    return outcome;
  }
  if (outcome.kind === 'setReturnReason') {
    assertReturnReasonOperation(payload, op, outcome);
    return outcome;
  }
  const { taskId, operation, acceptedAtUtc } = outcome;
  const expectedChanges =
    outcome.kind === 'editDoneOn'
      ? doneDateChanges(outcome.fields.weeklyFieldOrigins.doneDate)
      : activeLifecycleChanges(outcome.fields);
  const task = payload['task'];
  if (
    op.opType !== OpType.Update ||
    op.entityType !== 'TASK' ||
    op.entityId !== taskId ||
    (op.entityIds !== undefined && !deepEqual(op.entityIds, [taskId])) ||
    op.id !== operation.opId ||
    op.clientId !== operation.clientId ||
    op.timestamp !== acceptedAtUtc ||
    !isNativeUpdate(task) ||
    task.id !== taskId ||
    !deepEqual(task.changes, expectedChanges) ||
    (outcome.kind === 'editDoneOn' && Object.hasOwn(payload, 'weeklyCommandReceipt'))
  ) {
    throw new Error('Invalid weekly task operation');
  }
  return outcome;
};

const mergeDoneDateOutcome = (
  task: Task,
  { taskId, fields }: WeeklyDoneDateOutcome,
): Partial<Task> | undefined => {
  const { doneDate } = fields.weeklyFieldOrigins;
  const { weeklyPlanning } = task;
  if (taskId !== task.id || !isKnownWeeklyPlanning(weeklyPlanning)) return undefined;
  const changes = doneDateChanges(doneDate);
  if (
    !getDoneDateOrigin({
      ...task,
      ...changes,
      wontDoOn: changes.wontDoOn,
      weeklyFieldOrigins: fields.weeklyFieldOrigins,
    })
  )
    return undefined;

  const result = mergeWeeklyTaskLww(
    task,
    { ...changes, isDone: task.isDone, weeklyPlanning, ...fields },
    'patch',
  );
  if ('error' in result) throw new Error(`Weekly task update: ${result.error}`);
  const { weeklyFieldOrigins } = result.value;
  if (
    weeklyFieldOrigins?.doneDate !== doneDate ||
    task.weeklyFieldOrigins?.doneDate === doneDate
  )
    return undefined;
  return { ...changes, weeklyFieldOrigins };
};

const mergeWeeklyActiveOutcome = (
  task: Task,
  outcome: WeeklyLifecycleOutcome | WeeklyDoneDateOutcome,
): Partial<Task> | undefined => {
  if (outcome.kind === 'editDoneOn') return mergeDoneDateOutcome(task, outcome);
  const { fields, reminderCleanup } = outcome;
  const result = mergeWeeklyTaskLww(
    task,
    {
      ...fields,
      doneOn: fields.doneOn ?? undefined,
      wontDoOn: fields.wontDoOn ?? undefined,
    },
    'patch',
  );
  if ('error' in result) throw new Error(`Weekly task update: ${result.error}`);
  const { isDone, doneOn, wontDoOn, weeklyPlanning, weeklyFieldOrigins } = result.value;
  if (weeklyPlanning === task.weeklyPlanning) return undefined;
  return {
    isDone,
    doneOn,
    wontDoOn,
    weeklyPlanning,
    weeklyFieldOrigins,
    ...(reminderCleanup?.remindAt && { remindAt: undefined }),
    ...(reminderCleanup?.deadlineRemindAt && { deadlineRemindAt: undefined }),
  };
};

export const mergeWeeklyTaskUpdate = (
  task: Task,
  changes: Partial<Task>,
  outcome: WeeklyActiveOutcome | undefined,
): Partial<Task> | undefined => {
  if (!outcome) {
    // A native DTO can echo an older value and its origin without writing a revision.
    if (Object.hasOwn(changes, 'weeklyFieldOrigins')) {
      changes = { ...changes, weeklyFieldOrigins: task.weeklyFieldOrigins };
    }
    if (task.weeklyFieldOrigins?.priority && Object.hasOwn(changes, 'priority')) {
      return { ...changes, priority: task.priority };
    }
    return changes;
  }
  if (outcome.kind === 'setReturnReason') {
    const weeklyReturnNotes = mergeNotes(
      task.weeklyReturnNotes,
      outcome.fields.weeklyReturnNotes,
    );
    return deepEqual(task.weeklyReturnNotes, weeklyReturnNotes)
      ? undefined
      : { weeklyReturnNotes };
  }
  if (outcome.kind !== 'setPriority') return mergeWeeklyActiveOutcome(task, outcome);
  const merged = mergeWeeklyTaskLww(task, outcome.fields, 'patch');
  if ('error' in merged) throw new Error(`Weekly task update: ${merged.error}`);
  const { priority, weeklyFieldOrigins } = merged.value;
  if (outcome.origin === 'native') return { ...changes, priority, weeklyFieldOrigins };
  return weeklyFieldOrigins?.priority === outcome.fields.weeklyFieldOrigins.priority
    ? { priority, weeklyFieldOrigins }
    : undefined;
};
