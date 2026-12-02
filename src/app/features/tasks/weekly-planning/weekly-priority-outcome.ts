import { deepEqual } from '@sp/sync-core';
import { createEquals, createIs } from 'typia';
import { OpType, type Operation } from '../../../op-log/core/operation.types';
import type { Task, TaskPriority } from '../task.model';
import type { WeeklyBatchIdentity } from './weekly-batch-outcome';
import type { WeeklyOperation, WeeklyPriorityOrigin } from './weekly-task-state';

type Priority = TaskPriority | null;
type PriorityFields = {
  priority: Priority;
  weeklyFieldOrigins: { priority: WeeklyPriorityOrigin & { generation: number } };
};

export type WeeklyPriorityOutcome = {
  kind: 'setPriority';
  taskId: string;
  operation: WeeklyOperation;
  acceptedAtUtc: number;
  fields: PriorityFields;
} & ({ origin: 'manual'; requestId: string } | { origin: 'native' });

const isPriorityOutcome = createEquals<WeeklyPriorityOutcome>();
const isPriorityUpdate = createIs<{ id: string; changes: PriorityFields }>();

export const readPriorityOutcome = (
  value: unknown,
): WeeklyPriorityOutcome | undefined => {
  if (!isPriorityOutcome(value)) return undefined;
  const { taskId, operation, acceptedAtUtc, fields } = value;
  const { clientId, opId, generation } = fields.weeklyFieldOrigins.priority;
  if (
    !taskId.trim() ||
    !clientId.trim() ||
    !opId.trim() ||
    clientId !== operation.clientId ||
    opId !== operation.opId ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    !Number.isSafeInteger(acceptedAtUtc) ||
    (value.origin === 'manual' && !value.requestId.trim())
  ) {
    throw new Error('Invalid weekly priority outcome');
  }
  return value;
};

export const assertPriorityOperation = (
  payload: Record<string, unknown>,
  op: Operation,
  outcome: WeeklyPriorityOutcome,
): void => {
  const { taskId, operation, acceptedAtUtc, fields } = outcome;
  const task = payload['task'];
  if (
    op.opType !== OpType.Update ||
    op.entityType !== 'TASK' ||
    op.entityId !== taskId ||
    op.id !== operation.opId ||
    op.clientId !== operation.clientId ||
    op.timestamp !== acceptedAtUtc ||
    !isPriorityUpdate(task) ||
    task.id !== taskId ||
    (outcome.origin === 'manual'
      ? !deepEqual(task.changes, fields) ||
        (op.entityIds !== undefined && !deepEqual(op.entityIds, [taskId]))
      : Object.hasOwn(payload, 'weeklyCommandReceipt') ||
        task.changes.priority !== fields.priority ||
        !deepEqual(task.changes.weeklyFieldOrigins, fields.weeklyFieldOrigins))
  ) {
    throw new Error('Invalid weekly priority operation');
  }
};

export const preparePriorityOutcome = (
  task: Pick<Task, 'id' | 'weeklyFieldOrigins'>,
  priority: Priority,
  { clientId, opId, acceptedAtUtc }: WeeklyBatchIdentity,
  requestId?: string,
): WeeklyPriorityOutcome => {
  const generation = (task.weeklyFieldOrigins?.priority?.generation ?? 0) + 1;
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new Error('Invalid weekly priority generation');
  }
  const operation = { clientId, opId };
  return {
    kind: 'setPriority',
    taskId: task.id,
    operation,
    acceptedAtUtc,
    fields: { priority, weeklyFieldOrigins: { priority: { ...operation, generation } } },
    ...(requestId === undefined ? { origin: 'native' } : { origin: 'manual', requestId }),
  };
};
