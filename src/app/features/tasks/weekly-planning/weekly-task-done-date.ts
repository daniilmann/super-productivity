import { deepEqual } from '@sp/sync-core';
import type { Task } from '../task.model';
import {
  isKnownWeeklyPlanning,
  type WeeklyOperation,
  type WeeklyPlanning,
} from './weekly-task-state';

type DatePair = Readonly<{ doneOn: number | null; wontDoOn: number | null }>;

export interface WeeklyDoneDateOrigin {
  readonly taskId: string;
  readonly revision: WeeklyPlanning['revision'];
  readonly original: DatePair;
  readonly accepted: DatePair;
  readonly edit: WeeklyOperation;
  readonly sequence: number;
}

export const terminalDatePair = (doneOn: number, cancelled: boolean): DatePair => ({
  doneOn,
  wontDoOn: cancelled ? doneOn : null,
});

export const doneDateChanges = ({
  accepted,
}: WeeklyDoneDateOrigin): Pick<Task, 'doneOn' | 'wontDoOn'> => ({
  doneOn: accepted.doneOn ?? undefined,
  ...(accepted.wontDoOn !== null && { wontDoOn: accepted.wontDoOn }),
});

const hasEditIdentity = (edit: WeeklyOperation | undefined): boolean =>
  typeof edit?.clientId === 'string' &&
  edit.clientId.length > 0 &&
  typeof edit.opId === 'string' &&
  edit.opId.length > 0;

export const getDoneDateOrigin = (task: Task): WeeklyDoneDateOrigin | undefined => {
  const proof = task.weeklyFieldOrigins?.doneDate;
  const planning = task.weeklyPlanning;
  if (
    !proof ||
    !isKnownWeeklyPlanning(planning) ||
    !task.isDone ||
    proof.taskId !== task.id
  ) {
    return undefined;
  }

  const { revision, original, accepted, edit, sequence } = proof;
  // The terminal transition stamps the revision time into the original native pair.
  const originalDate = planning.revision.acceptedAtUtc;
  const cancelled = planning.cancellation !== undefined;
  if (
    !deepEqual(revision, planning.revision) ||
    !hasEditIdentity(edit) ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1 ||
    !Number.isSafeInteger(originalDate) ||
    !Number.isSafeInteger(task.doneOn) ||
    task.doneOn === undefined ||
    !deepEqual(original, terminalDatePair(originalDate, cancelled)) ||
    !deepEqual(accepted, terminalDatePair(task.doneOn, cancelled)) ||
    accepted.wontDoOn !== (task.wontDoOn ?? null)
  ) {
    return undefined;
  }
  return proof;
};

export const prepareDoneDateOrigin = (
  task: Task,
  doneOn: number,
  edit: WeeklyOperation,
): WeeklyDoneDateOrigin => {
  const planning = task.weeklyPlanning;
  if (!isKnownWeeklyPlanning(planning) || !task.isDone || task.doneOn === undefined) {
    throw new Error('staleTask');
  }
  const previous = getDoneDateOrigin(task);
  const cancelled = planning.cancellation !== undefined;
  const original = previous?.original ?? {
    doneOn: task.doneOn,
    wontDoOn: task.wontDoOn ?? null,
  };
  const origin: WeeklyDoneDateOrigin = {
    taskId: task.id,
    revision: planning.revision,
    original,
    accepted: terminalDatePair(doneOn, cancelled),
    edit,
    sequence: (previous?.sequence ?? 0) + 1,
  };
  if (
    !getDoneDateOrigin({
      ...task,
      doneOn,
      wontDoOn: origin.accepted.wontDoOn ?? undefined,
      weeklyFieldOrigins: { doneDate: origin },
    })
  ) {
    throw new Error('invalidInput');
  }
  return origin;
};
