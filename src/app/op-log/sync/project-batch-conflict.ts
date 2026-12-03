import { compareVectorClocks, VectorClockComparison } from '../../core/util/vector-clock';
import { assertWeeklyBatchOperation } from '../../features/tasks/weekly-planning/weekly-batch-outcome';
import {
  ActionType,
  isFullStateOpType,
  isMultiEntityPayload,
  OpType,
  type EntityConflict,
  type Operation,
  type VectorClock,
} from '../core/operation.types';
import type { OperationLogStoreService } from '../persistence/operation-log-store.service';
import { isPendingLocalEntryOf } from '../persistence/operation-log-store-rows';
import { toEntityKey } from '../util/entity-key.util';
import { getOpEntityIds } from '../util/get-op-entity-ids.util';

type BatchEdit = {
  kind: 'close' | 'rename';
  projectId: string;
  taskId: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isCapturedClose = (
  action: Record<string, unknown>,
  taskId: string,
  op: Operation,
): boolean => {
  const outcome = action['weeklyOutcome'];
  if (!isRecord(outcome) || Object.keys(outcome).length !== 1) return false;
  const close = outcome[taskId];
  if (
    !Object.hasOwn(outcome, taskId) ||
    !isRecord(close) ||
    close['cutoff'] !== 'before'
  ) {
    return false;
  }
  try {
    assertWeeklyBatchOperation(op.actionType, action, op);
    return true;
  } catch {
    return false;
  }
};

const readBatchEdit = (op: Operation): BatchEdit | undefined => {
  const { entityId: projectId, payload } = op;
  if (
    op.actionType !== ActionType.TASK_SHARED_BATCH_UPDATE_PROJECT ||
    op.opType !== OpType.Batch ||
    op.entityType !== 'PROJECT' ||
    !projectId?.trim() ||
    getOpEntityIds(op).length !== 1 ||
    !isMultiEntityPayload(payload) ||
    payload.entityChanges.length !== 0
  ) {
    return undefined;
  }

  const action = payload.actionPayload;
  if (
    !isRecord(action) ||
    action['projectId'] !== projectId ||
    !isRecord(action['createdTaskIds']) ||
    Object.keys(action['createdTaskIds']).length !== 0 ||
    !Array.isArray(action['operations']) ||
    action['operations'].length !== 1
  ) {
    return undefined;
  }
  const update: unknown = action['operations'][0];
  if (!isRecord(update) || update['type'] !== 'update') return undefined;
  const { taskId, updates } = update;
  if (
    typeof taskId !== 'string' ||
    !taskId.trim() ||
    !isRecord(updates) ||
    Object.keys(updates).length !== 1
  ) {
    return undefined;
  }

  if (!Object.hasOwn(action, 'weeklyOutcome') && typeof updates['title'] === 'string') {
    return { kind: 'rename', taskId, projectId };
  }
  return updates['isDone'] === true && isCapturedClose(action, taskId, op)
    ? { kind: 'close', taskId, projectId }
    : undefined;
};

const commutesWith = (edit: BatchEdit, other: Operation): boolean => {
  const otherEdit = readBatchEdit(other);
  return (
    otherEdit !== undefined &&
    edit.kind !== otherEdit.kind &&
    edit.projectId === otherEdit.projectId &&
    edit.taskId === otherEdit.taskId
  );
};

const touchesPair = (edit: BatchEdit, op: Operation): boolean =>
  isFullStateOpType(op.opType) ||
  (op.entityType === 'PROJECT' && getOpEntityIds(op).includes(edit.projectId)) ||
  (op.entityType === 'TASK' && getOpEntityIds(op).includes(edit.taskId));

export const canApplyBatchPair = (
  conflicts: readonly EntityConflict[],
  pending: ReadonlyMap<string, readonly Operation[]>,
  incoming: readonly Operation[],
): boolean => {
  const [conflict] = conflicts;
  if (conflicts.length !== 1 || conflict.entityType !== 'PROJECT') return false;
  const projectOps = pending.get(toEntityKey('PROJECT', conflict.entityId));
  const [local] = conflict.localOps;
  const [remote] = conflict.remoteOps;
  if (
    projectOps?.length !== 1 ||
    conflict.localOps.length !== 1 ||
    conflict.remoteOps.length !== 1 ||
    projectOps[0].id !== local.id ||
    local.clientId === remote.clientId ||
    compareVectorClocks(local.vectorClock, remote.vectorClock) !==
      VectorClockComparison.CONCURRENT
  ) {
    return false;
  }

  const edit = readBatchEdit(local);
  return (
    edit !== undefined &&
    commutesWith(edit, remote) &&
    !pending.get(toEntityKey('TASK', edit.taskId))?.length &&
    !incoming.some(
      (op) =>
        op.id !== remote.id &&
        touchesPair(edit, op) &&
        compareVectorClocks(op.vectorClock, local.vectorClock) !==
          VectorClockComparison.LESS_THAN,
    )
  );
};

type RejectedOperation = {
  opId: string;
  op: Operation;
  existingClock?: VectorClock;
};

/** The server has declined this ID. An applied row with its exact conflict
 * clock proves the pending edit can move past that row without replaying locally. */
export const rebaseProjectBatchRejections = async (
  rejected: readonly RejectedOperation[],
  store: OperationLogStoreService,
  underUploadAndLogLocks: (work: () => Promise<void>) => Promise<void>,
  assertFence?: (context: string) => void,
): Promise<Set<string>> => {
  const rebased = new Set<string>();
  for (const { opId, op, existingClock } of rejected) {
    const edit = readBatchEdit(op);
    if (
      !edit ||
      !existingClock ||
      compareVectorClocks(op.vectorClock, existingClock) !==
        VectorClockComparison.CONCURRENT
    ) {
      continue;
    }

    await underUploadAndLogLocks(async () => {
      const entry = await store.getOpById(opId);
      if (!isPendingLocalEntryOf(entry, op.clientId)) return;
      const order = compareVectorClocks(entry.op.vectorClock, existingClock);
      if (order === VectorClockComparison.GREATER_THAN) {
        // Another tab already moved this row while we waited for the locks.
        store.invalidateUnsyncedCache();
        rebased.add(opId);
        return;
      }
      if (order !== VectorClockComparison.CONCURRENT) return;

      const tail = await store.getOpsAfterSeq(entry.seq);
      const related = tail.filter(
        (row) =>
          row.rejectedAt === undefined &&
          row.reducerRejectedAt === undefined &&
          touchesPair(edit, row.op),
      );
      const [crossing] = related;
      if (
        related.length !== 1 ||
        crossing.source !== 'remote' ||
        crossing.applicationStatus !== 'applied' ||
        crossing.syncedAt === undefined ||
        crossing.op.clientId === op.clientId ||
        compareVectorClocks(crossing.op.vectorClock, existingClock) !==
          VectorClockComparison.EQUAL ||
        !commutesWith(edit, crossing.op)
      ) {
        return;
      }

      assertFence?.('project batch rejection rebase');
      const moved = await store.rebasePendingLocalOps([opId], existingClock);
      if (moved.length > 0) rebased.add(opId);
    });
  }
  return rebased;
};
