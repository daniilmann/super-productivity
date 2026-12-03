import type { VerifiedArchiveMove } from '../persistence/weekly-archive-move-evidence';
import { convertOpToAction } from './operation-converter.util';
import type { ArchiveModel } from '../../features/archive/archive.model';
import {
  ARCHIVE_TASK_YOUNG_TO_OLD_THRESHOLD,
  mapTasksToArchiveFormat,
  replaceTasksInArchive,
  sanitizeTasksForArchiving,
} from '../../features/archive/archive.service';
import { splitArchiveTasksByDoneOnThreshold } from '../../features/archive/util/sort-data-to-flush';
import {
  archiveTasks,
  preservesLocalArchive,
  type RestoreArchives,
} from '../../features/archive/weekly-restore-archive';
import { flattenTasks } from '../../features/tasks/store/task.selectors';
import type { TaskArchive, TaskWithSubTasks } from '../../features/tasks/task.model';
import type {
  ArchiveRootChange,
  RestorePlan,
} from '../../features/tasks/weekly-planning/weekly-restore-plan';
import type { loadAllData } from '../../root-store/meta/load-all-data.action';
import {
  applyArchiveMove,
  isArchiveMove,
  type ArchiveMove,
  type ArchiveMoveApplication,
} from './archive-move-reparent';
import { dropDeletedTagsFromArchivedTasks } from './drop-deleted-tags-from-archived-tasks';
import {
  ActionType,
  extractActionPayload,
  isFullStateOpType,
  isLwwUpdatePayload,
  isMultiEntityPayload,
  OpType,
  type Operation,
} from '../core/operation.types';

export type ArchiveProjection = Partial<RestoreArchives>;

const projectSnapshotPart = (
  current: TaskArchive | undefined,
  incoming: ArchiveModel | undefined,
  opType: OpType,
): TaskArchive | undefined => {
  const mayHaveExistingTasks = !current || current.ids.length > 0;
  if (!incoming || preservesLocalArchive(opType, mayHaveExistingTasks, incoming)) {
    return current;
  }
  // Match the archive reader's normalization after the snapshot is written.
  const task = incoming.task as Partial<TaskArchive> | undefined;
  return task && Array.isArray(task.ids) && task.entities
    ? incoming.task
    : archiveTasks(undefined);
};

export const projectArchiveSnapshot = (
  { young, old }: ArchiveProjection,
  snapshot: ReturnType<typeof loadAllData>['appDataComplete'],
  opType: OpType,
): ArchiveProjection => {
  const { archiveYoung, archiveOld } = snapshot as {
    archiveYoung?: ArchiveModel;
    archiveOld?: ArchiveModel;
  };
  return {
    young: projectSnapshotPart(young, archiveYoung, opType),
    old: projectSnapshotPart(old, archiveOld, opType),
  };
};

export const projectArchiveFlush = (
  { young, old }: ArchiveProjection,
  timestamp: number,
): ArchiveProjection => {
  if (!young || !old) return {};
  const { youngTaskState, oldTaskState } = splitArchiveTasksByDoneOnThreshold({
    youngTaskState: young,
    oldTaskState: old,
    threshold: ARCHIVE_TASK_YOUNG_TO_OLD_THRESHOLD,
    now: timestamp,
  });
  return { young: youngTaskState, old: oldTaskState };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const renamedTaskId = (op: Operation): string | undefined => {
  const { entityId, entityIds, payload } = op;
  if (
    op.actionType !== ActionType.TASK_SHARED_UPDATE ||
    op.opType !== OpType.Update ||
    op.entityType !== 'TASK' ||
    !entityId ||
    (entityIds && (entityIds.length !== 1 || entityIds[0] !== entityId)) ||
    isLwwUpdatePayload(payload) ||
    (isMultiEntityPayload(payload) &&
      (payload.entityChanges.length > 0 ||
        Object.keys(payload).some(
          (key) => key !== 'actionPayload' && key !== 'entityChanges',
        )))
  ) {
    return undefined;
  }
  const action = extractActionPayload(payload);
  if (
    !isRecord(action) ||
    Object.keys(action).some(
      (key) =>
        key !== 'task' &&
        (key !== 'isIgnoreShortSyntax' || typeof action[key] !== 'boolean'),
    )
  ) {
    return undefined;
  }
  const task = action['task'];
  if (!isRecord(task) || task['id'] !== entityId || Object.keys(task).length !== 2)
    return undefined;
  const changes = task['changes'];
  return isRecord(changes) &&
    Object.keys(changes).length === 1 &&
    Object.hasOwn(changes, 'title') &&
    typeof changes['title'] === 'string'
    ? entityId
    : undefined;
};

const includesRenameTarget = (op: Operation, renamed: Set<string>): boolean => {
  const action = extractActionPayload(op.payload);
  const tasks = isRecord(action) ? action['tasks'] : undefined;
  if (!Array.isArray(tasks)) return true;
  return tasks.some(
    (task: unknown) =>
      !isRecord(task) ||
      typeof task['id'] !== 'string' ||
      renamed.has(task['id']) ||
      (Array.isArray(task['subTaskIds']) &&
        task['subTaskIds'].some(
          (id: unknown) => typeof id === 'string' && renamed.has(id),
        )) ||
      (Array.isArray(task['subTasks']) &&
        task['subTasks'].some(
          (child: unknown) =>
            isRecord(child) &&
            typeof child['id'] === 'string' &&
            renamed.has(child['id']),
        )),
  );
};

// These reducers preserve the set of existing tags, even when they update a
// tag's task list. Archive-changing updates are still checked in the forward pass.
export const movesWithStableTags = (operations: readonly Operation[]): Set<string> => {
  const moveIds = new Set<string>();
  const renamed = new Set<string>();
  for (let index = operations.length - 1; index >= 0; index--) {
    const op = operations[index];
    if (isFullStateOpType(op.opType)) break;
    if (op.actionType === ActionType.TASK_SHARED_MOVE_TO_ARCHIVE) {
      if (renamed.size && includesRenameTarget(op, renamed)) break;
      moveIds.add(op.id);
    } else if (
      op.actionType !== ActionType.TASK_SHARED_RESTORE &&
      op.actionType !== ActionType.ARCHIVE_FLUSH_YOUNG_TO_OLD
    ) {
      const id = renamedTaskId(op);
      if (!id) break;
      renamed.add(id);
    }
  }
  return moveIds;
};

export const projectArchiveMove = (
  current: TaskArchive | undefined,
  tasks: TaskWithSubTasks[],
  existingTagIds: Set<string> | undefined,
): TaskArchive | undefined => {
  if (!current) return undefined;
  const inputs = dropDeletedTagsFromArchivedTasks(tasks, existingTagIds ?? new Set());
  if (!existingTagIds && inputs.some((task, index) => task !== tasks[index]))
    return undefined;
  const flatTasks = flattenTasks(sanitizeTasksForArchiving(inputs, 'Remote sync'));
  if (flatTasks.length === 0) return current;
  // Missing doneOn can require the writer's wall clock, which replay cannot prove.
  const records = mapTasksToArchiveFormat(flatTasks, undefined, 'Remote sync');
  return records.some(({ doneOn }) => doneOn === undefined)
    ? undefined
    : replaceTasksInArchive(records, current);
};

export const isValidRestoreTree = ({ rootId, participants }: RestorePlan): boolean => {
  const root = participants.find(({ task }) => task.id === rootId)?.task;
  if (!root) return false;
  const ids = new Set<string>();
  const children = new Set(root.subTaskIds);
  for (const { task } of participants) {
    if (typeof task.id !== 'string' || Object.hasOwn(Object.prototype, task.id))
      return false;
    if (ids.has(task.id)) return false;
    if (task.id !== rootId && (!children.has(task.id) || task.parentId !== rootId))
      return false;
    ids.add(task.id);
  }
  return true;
};

export const archiveRootChanges = (
  original: ArchiveMove,
  application: ArchiveMoveApplication,
): Map<string, ArchiveRootChange> => {
  const archiveRoots = (tasks: TaskWithSubTasks[]): Map<string, TaskWithSubTasks> => {
    const sanitized = sanitizeTasksForArchiving(tasks, 'Remote sync');
    const records = mapTasksToArchiveFormat(
      flattenTasks(sanitized),
      undefined,
      'Remote sync',
    );
    return new Map(
      records
        .filter(({ doneOn }) => doneOn !== undefined)
        .map((task) => [task.id, task as TaskWithSubTasks]),
    );
  };
  const originals = archiveRoots(original.tasks);
  const narrowed = archiveRoots(applyArchiveMove(original, application).tasks);
  const changes = new Map<string, ArchiveRootChange>();
  for (const { id, children } of application.roots) {
    const before = originals.get(id);
    const after = narrowed.get(id);
    if (before && after) changes.set(id, { before, after, removedChildren: children });
  }
  return changes;
};

export const projectStoredArchiveRootChanges = (
  proofs: readonly { id: string; proof: VerifiedArchiveMove | undefined }[],
): Map<string, ArchiveRootChange> => {
  const changes = new Map<string, ArchiveRootChange>();
  for (const { id, proof } of proofs) {
    if (!proof) continue;
    const action = convertOpToAction(proof.op);
    if (!isArchiveMove(action)) continue;
    const change = archiveRootChanges(action, proof.application).get(id);
    if (change) changes.set(id, change);
  }
  return changes;
};
