import type { ArchiveDbAdapter } from '../../core/persistence/archive-db-adapter.service';
import type { TaskArchive } from '../tasks/task.model';
import type { RestoreApplication } from '../tasks/weekly-planning/weekly-restore-plan';
import type { ArchiveModel } from './archive.model';

export interface RestoreArchives {
  young: TaskArchive;
  old: TaskArchive;
}

const emptyTasks: TaskArchive = { ids: [], entities: {} };

export const archiveTasks = (archive: ArchiveModel | undefined): TaskArchive =>
  archive?.task ?? emptyTasks;

export const preservesLocalArchive = (
  opType: string,
  hasExistingTasks: boolean,
  incoming: { task?: { ids?: readonly (string | number)[] } } | null,
): boolean =>
  (opType === 'SYNC_IMPORT' || opType === 'REPAIR') &&
  hasExistingTasks &&
  !incoming?.task?.ids?.length;

const loadArchivePair = (
  archive: ArchiveDbAdapter,
): Promise<[ArchiveModel | undefined, ArchiveModel | undefined]> =>
  Promise.all([archive.loadArchiveYoung(), archive.loadArchiveOld()]);

export const readRestoreArchives = async (
  archive: ArchiveDbAdapter,
): Promise<RestoreArchives> => {
  const [young, old] = await loadArchivePair(archive);
  return { young: archiveTasks(young), old: archiveTasks(old) };
};

export const removeRestoreIds = (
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
