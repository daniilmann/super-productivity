import type { Action } from '@ngrx/store';
import { deepEqual } from '@sp/sync-core';
import type { ClientIdService } from '../../../core/util/client-id.service';
import { PermanentDeferredWriteError } from '../../../op-log/core/errors/sync-errors';
import type { Operation } from '../../../op-log/core/operation.types';
import type { PersistentAction } from '../../../op-log/core/persistent-action.interface';
import type { OperationLogStoreService } from '../../../op-log/persistence/operation-log-store.service';
import {
  readWeeklyTaskUpdateOutcome,
  WEEKLY_ACTIVE_TASK_UPDATE_ACTION,
} from './weekly-active-outcome';
import {
  readWeeklyBatchIdentity,
  WEEKLY_PROJECT_BATCH_ACTION,
  type WeeklyBatchIdentity,
} from './weekly-batch-outcome';

export class WeeklyCaptureRejected extends Error {}

type Capture = {
  claimed: boolean;
  options?: { callerHoldsOperationLogLock: true };
  finish: (committed: boolean) => void;
};

// This handoff is local to the holder of OPERATION_LOG. The identity itself
// travels in the action payload, including ordinary writes and deferred retries.
const captures = new WeakMap<Action, Capture>();

export const getCapture = (action: Action): Capture | undefined => captures.get(action);

export const claimCapture = (action: Action): void => {
  const capture = captures.get(action);
  if (capture) capture.claimed = true;
};

const trackCapture = (
  action: Action,
  options?: Capture['options'],
): { capture: Capture; committed: Promise<boolean> } => {
  let finish!: Capture['finish'];
  const committed = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  const capture: Capture = { claimed: false, options, finish };
  captures.set(action, capture);
  return { capture, committed };
};

export const observeAutoCloseCapture = (action: Action): (() => Promise<boolean>) => {
  const { capture, committed } = trackCapture(action);
  return () => (capture.claimed ? committed : Promise.resolve(false));
};

export const dispatchAndConfirm = async (
  action: Action,
  dispatch: (action: Action) => void,
): Promise<void> => {
  const { capture, committed } = trackCapture(action, {
    callerHoldsOperationLogLock: true,
  });
  try {
    dispatch(action);
    if (!capture.claimed || !(await committed)) {
      const message =
        action.type === WEEKLY_ACTIVE_TASK_UPDATE_ACTION
          ? 'Weekly task update was not committed'
          : 'Weekly batch was not committed';
      throw capture.claimed ? new WeeklyCaptureRejected(message) : new Error(message);
    }
  } finally {
    captures.delete(action);
  }
};

export const identityForAction = (
  action: PersistentAction,
): WeeklyBatchIdentity | undefined => {
  const outcome: unknown = action['weeklyOutcome'];
  if (outcome === undefined) return undefined;
  if (action.type === WEEKLY_PROJECT_BATCH_ACTION)
    return readWeeklyBatchIdentity(outcome);
  if (action.type === WEEKLY_ACTIVE_TASK_UPDATE_ACTION) {
    const { operation, acceptedAtUtc } = readWeeklyTaskUpdateOutcome(outcome);
    return { ...operation, acceptedAtUtc };
  }
  return undefined;
};

export const verifyCommittedClient = async (
  clients: ClientIdService,
  { clientId }: WeeklyBatchIdentity,
): Promise<string> => {
  if ((await clients.loadCommittedClientId()) !== clientId) {
    throw new PermanentDeferredWriteError('The weekly batch client identity changed');
  }
  return clientId;
};

const findCommittedBatch = async (
  store: OperationLogStoreService,
  op: Operation,
): Promise<boolean> => {
  const entry = await store.getOpById(op.id);
  if (!entry) return false;

  // The committed entry owns the sequence and clock. A retry must reuse it
  // instead of advancing the clock or replacing it with a new append.
  if (
    entry.source !== 'local' ||
    entry.rejectedAt !== undefined ||
    entry.reducerRejectedAt !== undefined ||
    !deepEqual(entry.op, { ...op, vectorClock: entry.op.vectorClock })
  ) {
    throw new PermanentDeferredWriteError(
      'The reserved weekly batch ID is already in use',
    );
  }
  return true;
};

export const appendWeeklyBatch = async (
  store: OperationLogStoreService,
  op: Operation,
): Promise<boolean> => {
  if (await findCommittedBatch(store, op)) return false;
  try {
    await store.appendWithVectorClockOverwrite(op, 'local');
  } catch (error) {
    if (!(await findCommittedBatch(store, op))) throw error;
  }
  return true;
};
