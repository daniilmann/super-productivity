import type { Action } from '@ngrx/store';
import { TaskArchiveService } from '../../features/archive/task-archive.service';
import {
  isAcceptedRestoreAction,
  requireRestoreArchiveReplay,
  WeeklyRestoreReplayError,
} from '../../features/tasks/weekly-planning/weekly-restore-action';
import { isReturnReasonUpdate } from '../../features/tasks/weekly-planning/weekly-return-reason-outcome';
import type { PersistentAction } from '../core/persistent-action.interface';
import type { Injector } from '@angular/core';
import type { TaskWithSubTasks } from '../../features/tasks/task.model';
import { dropDeletedTagsFromArchivedTasks } from './drop-deleted-tags-from-archived-tasks';
import { invalidRestoreEvidence } from '../persistence/weekly-restore-evidence';
import { deepEqual } from '@sp/sync-core';
import { ArchiveStoreService } from '../persistence/archive-store.service';
import {
  applyArchiveMove,
  getArchiveMoveReplay,
  type ArchiveMove,
} from './archive-move-reparent';

const projectedTags = Symbol('projectedArchiveMoveTags');
type ProjectedTags = { [projectedTags]?: Set<string> };

export const withProjectedArchiveMoveTags = <T extends Action>(
  action: T,
  tags: Set<string>,
): T & ProjectedTags => ({ ...action, [projectedTags]: tags });

export const writeArchiveMove = async (
  injector: Injector,
  action: ArchiveMove & ProjectedTags,
  existingTagIds: Set<string>,
  write: (tasks: TaskWithSubTasks[]) => Promise<void>,
): Promise<void> => {
  const replay = getArchiveMoveReplay(action);
  const archive = replay && injector.get(ArchiveStoreService).archiveMove();
  const result =
    archive &&
    (await archive.read(
      replay.op,
      replay.mode === 'direct' ? replay.application : undefined,
    ));
  if (
    replay?.mode === 'checkpoint' &&
    (!result || !deepEqual(replay.application, result.application))
  ) {
    throw invalidRestoreEvidence();
  }
  if (result?.completed) return;
  const tasks = result
    ? applyArchiveMove(action, result.application).tasks
    : action.tasks;
  const filtered = dropDeletedTagsFromArchivedTasks(tasks, existingTagIds);
  const expected = action[projectedTags];
  if (
    expected &&
    !deepEqual(filtered, dropDeletedTagsFromArchivedTasks(tasks, expected))
  ) {
    throw new WeeklyRestoreReplayError('weeklyRestoreArchiveChanged');
  }
  await write(filtered);
  // The host can retry this op after a later restore has already removed R.
  if (result) await archive.complete(result);
};

export const applyAcceptedArchiveReplay = (
  injector: Injector,
  action: Action & { meta?: PersistentAction['meta'] },
): Promise<void> | undefined => {
  if (
    isAcceptedRestoreAction(action) ||
    (isReturnReasonUpdate(action.type, action) && action.meta?.isRemote)
  ) {
    return injector
      .get(TaskArchiveService)
      .applyRestoreArchives(requireRestoreArchiveReplay(action));
  }
  return undefined;
};
