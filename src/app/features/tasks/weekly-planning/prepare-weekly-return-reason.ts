import { deepEqual } from '@sp/sync-core';
import type { WeeklyTaskCommand } from '@super-productivity/plugin-api';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import type { RestoreArchives } from '../../archive/weekly-restore-archive';
import type { Task, TaskState } from '../task.model';
import type { PrepareWeeklyAction } from './prepare-weekly-active-lifecycle';
import type { WeeklyCommandReceipt } from './weekly-command-receipt';
import type { WeeklyOverviewTokenEncoder } from './weekly-overview-token';
import { prepareReturnReasonOutcome } from './weekly-return-reason-outcome';
import { mergeNotes } from './weekly-task-merge';
import {
  encodeLifecycle,
  projectReturn,
  rowWriteAvailability,
} from './weekly-task-overview';
import {
  getWeeklyToken,
  isValidWeeklyReason,
  type WeeklyTime,
} from './weekly-task-state';

export type ReturnReasonCommand = Extract<WeeklyTaskCommand, { kind: 'setReturnReason' }>;

const ownTask = (
  entityState: Pick<TaskState, 'ids' | 'entities'>,
  id: string,
): Task | undefined =>
  entityState.ids.includes(id) &&
  Object.hasOwn(entityState.entities, id) &&
  entityState.entities[id]?.id === id
    ? entityState.entities[id]
    : undefined;

export const reasonTaskSources = (
  active: TaskState,
  { young, old }: RestoreArchives,
  taskId: string,
): {
  task: Task | undefined;
  location: 'active' | 'young' | 'old';
  archive: Task[];
} => {
  const activeTask = ownTask(active, taskId);
  const youngTask = ownTask(young, taskId);
  const oldTask = ownTask(old, taskId);
  return {
    task: activeTask ?? youngTask ?? oldTask,
    location: activeTask ? 'active' : youngTask ? 'young' : 'old',
    archive: [youngTask, oldTask].filter((task) => task !== undefined),
  };
};

const sameReturn = (task: Task, other: Task, time: WeeklyTime): boolean => {
  const fact = projectReturn(task, time);
  const otherFact = projectReturn(other, time);
  return (
    fact?.certainty === 'confirmed' &&
    otherFact?.certainty === 'confirmed' &&
    fact.assignmentId === otherFact.assignmentId &&
    fact.endUtc === otherFact.endUtc &&
    fact.endDate === otherFact.endDate &&
    fact.zone === otherFact.zone &&
    deepEqual(getWeeklyToken(task, 'young'), getWeeklyToken(other, 'young'))
  );
};

export const prepareWeeklyReturnReason = async (
  command: ReturnReasonCommand,
  readActive: () => TaskState,
  archives: RestoreArchives,
  encode: WeeklyOverviewTokenEncoder,
  receipt?: WeeklyCommandReceipt,
): Promise<PrepareWeeklyAction> => {
  const reason = command.reason.trim();
  if (!isValidWeeklyReason(command.reason)) throw new Error('invalidInput');
  const readSources = (): ReturnType<typeof reasonTaskSources> => {
    const active = readActive();
    if (!active.isDataLoaded) throw new Error('incompleteSnapshot');
    return reasonTaskSources(active, archives, command.taskId);
  };
  const shown = readSources();
  if (!shown.task) throw new Error('missingTask');
  const token = getWeeklyToken(shown.task, shown.location);
  if ((await encodeLifecycle(encode, token)) !== command.expectedToken)
    throw new Error('staleTask');

  return (identity, time) => {
    const { task, location, archive } = readSources();
    if (!task || !deepEqual(getWeeklyToken(task, location), token))
      throw new Error('staleTask');
    const availability = rowWriteAvailability(task, time, { available: true });
    if (!availability.available) throw new Error(availability.reason);
    const fact = projectReturn(task, time);
    if (
      fact?.certainty !== 'confirmed' ||
      fact.assignmentId !== command.assignmentId ||
      (location !== 'active' && archive.some((copy) => !sameReturn(task, copy, time)))
    )
      throw new Error('staleTask');

    const currentNotes = mergeNotes(
      task.weeklyReturnNotes,
      ...archive.map((copy) => copy.weeklyReturnNotes),
    );
    const previous =
      currentNotes && Object.hasOwn(currentNotes, command.assignmentId)
        ? currentNotes[command.assignmentId]
        : undefined;
    const weeklyOutcome = prepareReturnReasonOutcome(
      { ...command, reason },
      previous,
      identity,
    );
    return TaskSharedActions.updateTask({
      task: { id: task.id, changes: weeklyOutcome.fields },
      weeklyOutcome,
      ...(receipt && { weeklyCommandReceipt: receipt }),
    });
  };
};
