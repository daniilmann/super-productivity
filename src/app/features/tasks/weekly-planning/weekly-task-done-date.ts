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
    !deepEqual(original, {
      doneOn: originalDate,
      wontDoOn: cancelled ? originalDate : null,
    }) ||
    !deepEqual(accepted, {
      doneOn: task.doneOn,
      wontDoOn: cancelled ? task.doneOn : null,
    }) ||
    accepted.wontDoOn !== (task.wontDoOn ?? null)
  ) {
    return undefined;
  }
  return proof;
};
