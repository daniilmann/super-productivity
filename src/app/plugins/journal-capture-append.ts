import type { Action } from '@ngrx/store';
import type { Operation } from '../op-log/core/operation.types';
import type { JournalAppendTracker } from './journal-append-tracker';

export const journalAppend = async (
  tracker: JournalAppendTracker,
  action: Action,
  op: Operation,
  append: () => Promise<{ appended: boolean; seq: number }>,
): Promise<boolean> => {
  tracker.start(action, op);
  try {
    const result = await append();
    tracker.committed(action, result.seq);
    return result.appended;
  } catch (error) {
    tracker.aborted(action, error);
    throw error;
  }
};
