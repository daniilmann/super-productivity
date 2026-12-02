import { createIs } from 'typia';
import { ActionType, OpType, type Operation } from '../../../op-log/core/operation.types';
import { readWeeklyCommandReceipt } from './weekly-command-receipt';
import type { WeeklyBatchIdentity } from './weekly-batch-outcome';
import { WeeklyRestoreReplayError } from './weekly-restore-action';
import type { RestorePlan } from './weekly-restore-plan';
import { isKnownWeeklyPlanning } from './weekly-task-state';

const isRestorePlan = createIs<RestorePlan>();
const isTaskReference = createIs<{ id: string }>();
const RESTORE_ACTION: string = ActionType.TASK_SHARED_RESTORE;

const invalidPlan = (): WeeklyRestoreReplayError =>
  new WeeklyRestoreReplayError('weeklyRestoreInvalidPlan');

export const readAcceptedRestore = (value: unknown): RestorePlan => {
  if (!isRestorePlan(value)) throw invalidPlan();
  return value;
};

export const restoreIdentity = ({
  rootId,
  participants,
}: RestorePlan): WeeklyBatchIdentity => {
  const planning = participants.find(({ task }) => task.id === rootId)?.task
    .weeklyPlanning;
  if (!isKnownWeeklyPlanning(planning)) throw invalidPlan();
  const { origin, acceptedAtUtc } = planning.revision;
  if (!Number.isSafeInteger(acceptedAtUtc)) throw invalidPlan();
  return { ...origin, acceptedAtUtc };
};

export const assertWeeklyRestoreOperation = (
  actionType: string,
  payload: Record<string, unknown> | undefined,
  op: Operation,
): RestorePlan | undefined => {
  if (
    actionType !== RESTORE_ACTION ||
    !payload ||
    !Object.hasOwn(payload, 'weeklyOutcome')
  ) {
    return undefined;
  }
  const plan = readAcceptedRestore(payload['weeklyOutcome']);
  const { rootId, requestId } = plan;
  const task = payload['task'];
  if (
    op.opType !== OpType.Update ||
    op.entityType !== 'TASK' ||
    op.entityId !== rootId ||
    (op.entityIds && (op.entityIds.length !== 1 || op.entityIds[0] !== rootId)) ||
    !isTaskReference(task) ||
    task.id !== rootId
  )
    throw invalidPlan();
  if (requestId !== undefined || Object.hasOwn(payload, 'weeklyCommandReceipt')) {
    const identity = restoreIdentity(plan);
    if (
      !requestId?.trim() ||
      !readWeeklyCommandReceipt(payload['weeklyCommandReceipt']) ||
      identity.opId !== op.id ||
      identity.clientId !== op.clientId ||
      identity.acceptedAtUtc !== op.timestamp
    )
      throw invalidPlan();
  }
  return plan;
};
