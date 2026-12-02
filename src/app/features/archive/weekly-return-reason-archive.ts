import { deepEqual } from '@sp/sync-core';
import type { TaskArchive } from '../tasks/task.model';
import type { WeeklyReturnReasonOutcome } from '../tasks/weekly-planning/weekly-return-reason-outcome';
import { mergeNotes } from '../tasks/weekly-planning/weekly-task-merge';

export const applyReturnReasonToArchive = (
  archive: TaskArchive,
  { taskId, fields }: WeeklyReturnReasonOutcome,
): TaskArchive => {
  const task = Object.hasOwn(archive.entities, taskId) && archive.entities[taskId];
  if (!task || task.id !== taskId || !archive.ids.includes(taskId)) return archive;
  const weeklyReturnNotes = mergeNotes(task.weeklyReturnNotes, fields.weeklyReturnNotes);
  if (deepEqual(task.weeklyReturnNotes, weeklyReturnNotes)) return archive;
  return {
    ...archive,
    entities: Object.assign({}, archive.entities, {
      [taskId]: { ...task, weeklyReturnNotes },
    }),
  };
};
