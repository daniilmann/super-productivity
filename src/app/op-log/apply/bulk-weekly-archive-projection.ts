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
import { TAG_FEATURE_NAME } from '../../features/tag/store/tag.reducer';
import { flattenTasks } from '../../features/tasks/store/task.selectors';
import type { TaskArchive, TaskWithSubTasks } from '../../features/tasks/task.model';
import type { ArchiveRootChange } from '../../features/tasks/weekly-planning/weekly-restore-plan';
import type { RootState } from '../../root-store/root-state';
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
  isFullStateOpType,
  type Operation,
  type OpType,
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

// The writer filters tags against the final store. This suffix has no reducers
// that change tag membership, so its current tag IDs are also the final IDs.
export const movesWithStableTags = (operations: readonly Operation[]): Set<string> => {
  const moveIds = new Set<string>();
  for (let index = operations.length - 1; index >= 0; index--) {
    const op = operations[index];
    if (isFullStateOpType(op.opType)) break;
    if (op.actionType === ActionType.TASK_SHARED_MOVE_TO_ARCHIVE) {
      moveIds.add(op.id);
    } else if (
      op.actionType !== ActionType.TASK_SHARED_RESTORE &&
      op.actionType !== ActionType.ARCHIVE_FLUSH_YOUNG_TO_OLD
    ) {
      break;
    }
  }
  return moveIds;
};

export const projectArchiveMove = (
  current: TaskArchive | undefined,
  tasks: TaskWithSubTasks[],
  stateWithStableTags: RootState | undefined,
): TaskArchive | undefined => {
  if (!current) return undefined;
  const tagIds = stateWithStableTags?.[TAG_FEATURE_NAME].ids;
  const inputs = dropDeletedTagsFromArchivedTasks(
    tasks,
    new Set(tagIds as string[] | undefined),
  );
  if (!tagIds && inputs.some((task, index) => task !== tasks[index])) return undefined;
  const flatTasks = flattenTasks(sanitizeTasksForArchiving(inputs, 'Remote sync'));
  if (flatTasks.length === 0) return current;
  // Missing doneOn can require the writer's wall clock, which replay cannot prove.
  const records = mapTasksToArchiveFormat(flatTasks, undefined, 'Remote sync');
  return records.some(({ doneOn }) => doneOn === undefined)
    ? undefined
    : replaceTasksInArchive(records, current);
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
