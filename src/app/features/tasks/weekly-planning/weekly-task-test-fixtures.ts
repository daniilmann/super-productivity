import type { Task } from '../task.model';
import type { WeeklyPlanning } from './weekly-task-state';

const isFormatOnePlanning = (planning: {
  readonly format: number;
}): planning is WeeklyPlanning => planning.format === 1;

export const readFormatOnePlanningForTest = (
  planning: Task['weeklyPlanning'],
): WeeklyPlanning | undefined => {
  if (planning === undefined) return undefined;
  if (!isFormatOnePlanning(planning))
    throw new Error('Expected weekly planning format 1');
  return planning;
};
