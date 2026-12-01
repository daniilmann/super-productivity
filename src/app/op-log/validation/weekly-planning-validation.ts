import { createIs } from 'typia';
import type { Task, TaskArchive, TaskState } from '../../features/tasks/task.model';
import type { ArchiveModel } from '../../features/time-tracking/time-tracking.model';
import type { ValidationResult } from '../core/types/sync.types';
import type { AppDataComplete } from '../model/model-config';

const archiveParts = ['archiveYoung', 'archiveOld'] as const;
const isValidWeeklyPlanning = createIs<Task['weeklyPlanning']>();

type ArchivePart = (typeof archiveParts)[number];

// Typia reads properties structurally, including inherited ones and named array properties.
const isWeeklyPlanningEnvelope = (planning: unknown): boolean => {
  if (planning === undefined || planning === null || typeof planning !== 'object') {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(planning);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Object.prototype.propertyIsEnumerable.call(planning, 'format')
  );
};

const validateWeeklyPlanningFields = <T>(
  data: T,
  taskState: Pick<TaskArchive, 'entities'> | undefined,
  part: 'task' | ArchivePart,
  validateSchema = false,
): ValidationResult<T> => {
  const invalid = Object.values(taskState?.entities ?? {}).some((task) => {
    const planning = task?.weeklyPlanning;
    return (
      planning !== undefined &&
      (!isWeeklyPlanningEnvelope(planning) ||
        (validateSchema && !isValidWeeklyPlanning(planning)))
    );
  });
  if (!invalid) return { success: true, data };

  // Report only the section, without an entity ID or the failing value.
  const path = part === 'task' ? 'task.weeklyPlanning' : `${part}.task.weeklyPlanning`;
  return {
    success: false,
    data,
    errors: [{ path, expected: 'Valid weekly planning', value: undefined }],
  };
};

export const validateTask = (data: TaskState): ValidationResult<TaskState> =>
  validateWeeklyPlanningFields(data, data, 'task');

export const validateArchive = (
  data: ArchiveModel,
  part: ArchivePart,
): ValidationResult<ArchiveModel> => validateWeeklyPlanningFields(data, data.task, part);

export const validateSnapshot = (
  data: AppDataComplete,
): ValidationResult<AppDataComplete> => {
  const active = validateWeeklyPlanningFields(data, data.task, 'task');
  if (!active.success) return active;

  // Whole-snapshot Typia validation skips the archive schemas.
  const archives: Partial<Pick<AppDataComplete, ArchivePart>> = data;
  for (const part of archiveParts) {
    const archive = validateWeeklyPlanningFields(data, archives[part]?.task, part, true);
    if (!archive.success) return archive;
  }
  return active;
};
