import type { ArchiveDbAdapter } from '../../core/persistence/archive-db-adapter.service';
import type { TaskArchive } from '../tasks/task.model';
import { WeeklyRestoreReplayError } from '../tasks/weekly-planning/weekly-restore-action';
import {
  archiveMatchesRestoreInput,
  type RestoreApplication,
} from '../tasks/weekly-planning/weekly-restore-plan';
import type { ArchiveModel } from './archive.model';

export interface RestoreArchives {
  young: TaskArchive;
  old: TaskArchive;
}

const emptyTasks: TaskArchive = { ids: [], entities: {} };

const loadArchivePair = (
  archive: ArchiveDbAdapter,
): Promise<[ArchiveModel | undefined, ArchiveModel | undefined]> =>
  Promise.all([archive.loadArchiveYoung(), archive.loadArchiveOld()]);

export const readRestoreArchives = async (
  archive: ArchiveDbAdapter,
): Promise<RestoreArchives> => {
  const [young, old] = await loadArchivePair(archive);
  return { young: young?.task ?? emptyTasks, old: old?.task ?? emptyTasks };
};

const removeRestoreIds = (
  tasks: TaskArchive,
  application: RestoreApplication,
  part: keyof RestoreArchives,
): TaskArchive => {
  const ids = new Set(
    Object.entries(application.byId)
      .filter(([, result]) => result[part].kind === 'remove')
      .map(([id]) => id),
  );
  if (ids.size === 0) return tasks;

  const entities = Object.fromEntries(
    Object.entries(tasks.entities).filter(([id]) => !ids.has(id)),
  );
  return { ...tasks, ids: tasks.ids.filter((id) => !ids.has(id)), entities };
};

export const projectRestoreArchives = (
  { young, old }: RestoreArchives,
  application: RestoreApplication,
): RestoreArchives => ({
  young: removeRestoreIds(young, application, 'young'),
  old: removeRestoreIds(old, application, 'old'),
});

// The caller holds TASK_ARCHIVE for this complete read/check/write sequence.
export const writeRestoreArchives = async (
  archive: ArchiveDbAdapter,
  application: RestoreApplication,
): Promise<void> => {
  try {
    const [young, old] = await loadArchivePair(archive);
    const before = { young: young?.task ?? emptyTasks, old: old?.task ?? emptyTasks };
    if (
      !archiveMatchesRestoreInput(before.young, application, 'young') ||
      !archiveMatchesRestoreInput(before.old, application, 'old')
    ) {
      throw new WeeklyRestoreReplayError('weeklyRestoreArchiveChanged');
    }

    const after = projectRestoreArchives(before, application);
    if (young && after.young !== before.young) {
      await archive.saveArchiveYoung({ ...young, task: after.young });
    }
    if (old && after.old !== before.old) {
      await archive.saveArchiveOld({ ...old, task: after.old });
    }
  } catch (error) {
    if (error instanceof WeeklyRestoreReplayError) throw error;
    throw new WeeklyRestoreReplayError('weeklyRestoreArchiveUnavailable');
  }
};
