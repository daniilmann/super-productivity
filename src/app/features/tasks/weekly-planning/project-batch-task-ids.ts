import type { BatchOperation } from '@super-productivity/plugin-api';
import type { Task } from '../task.model';

type TaskEntities = Readonly<Record<string, Task | undefined>>;

export const isTempId = (id: string): boolean =>
  id.startsWith('temp-') || id.startsWith('temp_');

export const resolveTempId = (
  id: string,
  createdTaskIds: Record<string, string>,
): string =>
  isTempId(id) && Object.hasOwn(createdTaskIds, id) ? createdTaskIds[id] || id : id;

/** Match removeMany: direct targets and their listed children at chunk entry. */
export const projectBatchDeletions = (
  operations: readonly BatchOperation[],
  entities: TaskEntities,
): string[] =>
  operations.flatMap((op) => {
    if (op.type !== 'delete' || !Object.hasOwn(entities, op.taskId)) return [];
    const task = entities[op.taskId];
    if (!task) return [];
    const children = Array.isArray(task.subTaskIds) ? task.subTaskIds : [];
    return [op.taskId, ...children];
  });

export const assertWeeklyBatchTaskProject = (task: Task, projectId: string): void => {
  if (task.projectId !== projectId) throw new Error('Weekly batch: projectMismatch');
};
