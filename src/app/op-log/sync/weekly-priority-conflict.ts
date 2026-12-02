import { deepEqual } from '@sp/sync-core';
import { createIs } from 'typia';
import type { Task } from '../../features/tasks/task.model';
import { readPriorityOutcome } from '../../features/tasks/weekly-planning/weekly-priority-outcome';
import { comparePriorityOrigins } from '../../features/tasks/weekly-planning/weekly-task-merge';
import type { WeeklyPriorityOrigin } from '../../features/tasks/weekly-planning/weekly-task-state';
import {
  ActionType,
  extractActionPayload,
  isLwwUpdatePayload,
  OpType,
  type EntityConflict,
  type Operation,
} from '../core/operation.types';
import { isMultiEntityOperation } from '../util/get-op-entity-ids.util';

type PriorityPair = {
  priority: NonNullable<Task['priority']> | null;
  weeklyFieldOrigins: { priority: WeeklyPriorityOrigin };
};
type FieldGroup = { timestamp: number; changes: Record<string, unknown> };
const isPriorityPair = createIs<PriorityPair>();

const isTaskUpdate = (op: Operation): boolean =>
  op.entityType === 'TASK' &&
  op.opType === OpType.Update &&
  !isMultiEntityOperation(op) &&
  op.actionType !== ActionType.TASK_SHARED_MOVE_TO_ARCHIVE &&
  op.actionType !== ActionType.TASK_SHARED_RESTORE;

const readPriority = (op: Operation): PriorityPair | undefined => {
  if (!isTaskUpdate(op)) return undefined;
  if (isLwwUpdatePayload(op.payload)) {
    const data = op.payload.actionPayload;
    if (!isPriorityPair(data)) return undefined;
    return {
      priority: data.priority,
      weeklyFieldOrigins: { priority: data.weeklyFieldOrigins.priority },
    };
  }
  if (op.actionType === ActionType.TASK_SHARED_UPDATE) {
    return readPriorityOutcome(extractActionPayload(op.payload)['weeklyOutcome'])?.fields;
  }
  return undefined;
};

const bestPriority = (
  ops: Operation[],
): { pair: PriorityPair; op: Operation } | undefined => {
  let winner: { pair: PriorityPair; op: Operation } | undefined;
  for (const op of ops) {
    const pair = readPriority(op);
    if (
      pair &&
      comparePriorityOrigins(
        pair.weeklyFieldOrigins.priority,
        winner?.pair.weeklyFieldOrigins.priority ?? null,
      ) > 0
    ) {
      winner = { pair, op };
    }
  }
  return winner;
};

const withoutPriority = (changes: Record<string, unknown>): Record<string, unknown> => {
  const { weeklyFieldOrigins, ...remaining } = changes;
  delete remaining['priority'];
  if (weeklyFieldOrigins && typeof weeklyFieldOrigins === 'object') {
    const origins = { ...weeklyFieldOrigins } as Record<string, unknown>;
    delete origins['priority'];
    if (Object.keys(origins).length > 0) remaining['weeklyFieldOrigins'] = origins;
  }
  return remaining;
};

export const reconcilePriorityFieldGroups = (
  { localOps, remoteOps }: EntityConflict,
  groups: FieldGroup[] | undefined,
): FieldGroup[] | undefined => {
  if (!groups) return groups;
  const local = bestPriority(localOps);
  if (!local) return groups;
  const remote = bestPriority(remoteOps);
  const remaining = groups
    .map(({ timestamp, changes }) => ({ timestamp, changes: withoutPriority(changes) }))
    .filter(({ changes }) => Object.keys(changes).length > 0);
  if (
    !remote ||
    comparePriorityOrigins(
      local.pair.weeklyFieldOrigins.priority,
      remote.pair.weeklyFieldOrigins.priority,
    ) > 0
  ) {
    const group = remaining.find(({ timestamp }) => timestamp === local.op.timestamp);
    if (group)
      Object.assign(group.changes, local.pair, {
        weeklyFieldOrigins: {
          ...(group.changes['weeklyFieldOrigins'] as object | undefined),
          ...local.pair.weeklyFieldOrigins,
        },
      });
    else remaining.push({ timestamp: local.op.timestamp, changes: local.pair });
    remaining.sort((a, b) => a.timestamp - b.timestamp);
  }
  return remaining;
};

export const survivingPriorityFields = (
  conflict: EntityConflict,
  entity: Record<string, unknown>,
): PriorityPair | undefined => {
  if (
    conflict.entityType !== 'TASK' ||
    !conflict.remoteOps.every(isTaskUpdate) ||
    !isPriorityPair(entity)
  ) {
    return undefined;
  }
  // A queued LWW row may be the only pending carrier of the accepted revision.
  for (const op of conflict.localOps) {
    const pair = readPriority(op);
    if (pair && samePriority(pair, entity)) return pair;
  }
  return undefined;
};

const samePriority = (a: PriorityPair, b: PriorityPair): boolean =>
  a.priority === b.priority &&
  deepEqual(a.weeklyFieldOrigins.priority, b.weeklyFieldOrigins.priority);

const withPriority = (
  fields: Record<string, unknown>,
  pair: PriorityPair,
): Record<string, unknown> => ({
  ...fields,
  ...pair,
  weeklyFieldOrigins: {
    ...(fields['weeklyFieldOrigins'] as object | undefined),
    ...pair.weeklyFieldOrigins,
  },
});

export const reconcileSurvivingPriority = (
  conflict: EntityConflict,
  entity: Record<string, unknown>,
  fields: Record<string, unknown>,
): Record<string, unknown> => {
  if (!bestPriority(conflict.localOps)) return fields;
  const remaining = withoutPriority(fields);
  const pair = survivingPriorityFields(conflict, entity);
  return pair ? withPriority(remaining, pair) : remaining;
};

const incomingSnapshotPriority = (conflict: EntityConflict): PriorityPair | undefined => {
  if (
    conflict.entityType !== 'TASK' ||
    !conflict.localOps.every(isTaskUpdate) ||
    !conflict.remoteOps.every(isTaskUpdate)
  ) {
    return undefined;
  }
  return bestPriority(
    conflict.remoteOps.filter((op) => op.actionType === ActionType.TASK_SHARED_UPDATE),
  )?.pair;
};

/** A whole-task local winner still takes a stronger incoming priority revision. */
export const taskSnapshotWithIncomingPriority = (
  conflict: EntityConflict,
  entity: unknown,
): unknown => {
  const pair = incomingSnapshotPriority(conflict);
  if (!pair || !entity || typeof entity !== 'object') return entity;
  const task = entity as Partial<Task>;
  return comparePriorityOrigins(
    pair.weeklyFieldOrigins.priority,
    task.weeklyFieldOrigins?.priority ?? null,
  ) > 0
    ? withPriority(entity as Record<string, unknown>, pair)
    : entity;
};

export const carriesIncomingSnapshotPriority = (
  conflict: EntityConflict,
  localWinOp: Operation,
): boolean => {
  if (
    !isLwwUpdatePayload(localWinOp.payload) ||
    localWinOp.payload.lwwUpdateMode !== 'replace'
  ) {
    return false;
  }
  const incoming = incomingSnapshotPriority(conflict);
  const data = localWinOp.payload.actionPayload;
  return !!incoming && isPriorityPair(data) && samePriority(incoming, data);
};

export const isPriorityOnlyConflictPatch = (fields: Record<string, unknown>): boolean =>
  isPriorityPair(fields) &&
  Object.keys(fields).length === 2 &&
  Object.keys(fields.weeklyFieldOrigins).length === 1;
