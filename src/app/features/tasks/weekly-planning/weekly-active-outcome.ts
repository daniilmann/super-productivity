import { deepEqual } from '@sp/sync-core';
import { createEquals } from 'typia';
import { ActionType, OpType, type Operation } from '../../../op-log/core/operation.types';
import type { Task } from '../task.model';
import { mergeWeeklyTaskLww } from './weekly-task-merge';
import type {
  ActiveWeeklyIntent,
  prepareWeeklyTransition,
  WeeklyPlanning,
} from './weekly-task-state';

type Transition = Extract<
  ReturnType<typeof prepareWeeklyTransition>,
  { ok: true }
>['value'];

export type WeeklyActiveOutcome = Transition & {
  kind: ActiveWeeklyIntent['kind'];
  fields: Transition['fields'] & { weeklyPlanning: WeeklyPlanning };
  reminderCleanup?: { remindAt: boolean; deadlineRemindAt: boolean };
};

type NativeChanges = Pick<Task, 'isDone' | 'doneOn' | 'wontDoOn'>;
export const WEEKLY_ACTIVE_TASK_UPDATE_ACTION: string = ActionType.TASK_SHARED_UPDATE;

export const activeLifecycleChanges = ({
  isDone,
  doneOn,
  wontDoOn,
}: WeeklyActiveOutcome['fields']): NativeChanges => ({
  isDone,
  ...(doneOn !== null && { doneOn }),
  ...(wontDoOn !== null && { wontDoOn }),
});

const isWeeklyActiveOutcome = createEquals<WeeklyActiveOutcome>();
const isNativeUpdate = createEquals<{ id: string; changes: NativeChanges }>();

const validTransition = (outcome: WeeklyActiveOutcome): boolean => {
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
}: WeeklyActiveOutcome): boolean => {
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

export const readWeeklyActiveOutcome = (value: unknown): WeeklyActiveOutcome => {
  if (!isWeeklyActiveOutcome(value)) throw new Error('Invalid weekly task outcome');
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

export const assertWeeklyActiveOperation = (
  actionType: string,
  payload: Record<string, unknown> | undefined,
  op: Operation,
): boolean => {
  if (
    actionType !== WEEKLY_ACTIVE_TASK_UPDATE_ACTION ||
    !payload ||
    !Object.hasOwn(payload, 'weeklyOutcome')
  ) {
    return false;
  }
  const { taskId, operation, acceptedAtUtc, fields } = readWeeklyActiveOutcome(
    payload['weeklyOutcome'],
  );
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
    !deepEqual(task.changes, activeLifecycleChanges(fields))
  ) {
    throw new Error('Invalid weekly task operation');
  }
  return true;
};

export const mergeWeeklyActiveOutcome = (
  task: Task,
  { fields, reminderCleanup }: WeeklyActiveOutcome,
): Partial<Task> | undefined => {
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
