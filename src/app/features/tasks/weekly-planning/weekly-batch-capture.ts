import type { Action } from '@ngrx/store';
import { journalAppend } from '../../../plugins/journal-capture-append';
import type { JournalAppendTracker } from '../../../plugins/journal-append-tracker';
export { JournalAppendTracker } from '../../../plugins/journal-append-tracker';
import { deepEqual } from '@sp/sync-core';
import type { ClientIdService } from '../../../core/util/client-id.service';
import { PermanentDeferredWriteError } from '../../../op-log/core/errors/sync-errors';
import type { Operation } from '../../../op-log/core/operation.types';
import type { PersistentAction } from '../../../op-log/core/persistent-action.interface';
import { getKrDecisionOperationId } from '../../../op-log/persistence/assistant-journal-operations';
import type { OperationLogStoreService } from '../../../op-log/persistence/operation-log-store.service';
import {
  RETURN_REASON_APPLICATION,
  withStagedRestores,
  type ArchiveApplication,
} from '../../../op-log/persistence/weekly-restore-evidence';
import {
  getNativePriorityCapture,
  loadNativePriorityClient,
} from './native-priority-capture';
import type { Task } from '../task.model';
import { isReducerRejectedAction } from '../../../root-store/meta/reducer-failure-guard.meta-reducer';
import { OpLog } from '../../../core/log';
import {
  isAcceptedRestoreAction,
  requireRestoreApplication,
} from './weekly-restore-action';
import { isReturnReasonUpdate } from './weekly-return-reason-outcome';
import { readAcceptedRestore, restoreIdentity } from './weekly-restore-outcome';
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
  if (isAcceptedRestoreAction(action)) {
    return restoreIdentity(readAcceptedRestore(action.weeklyOutcome));
  }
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
): Promise<number | undefined> => {
  const entry = await store.getOpById(op.id);
  if (!entry) return undefined;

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
  return entry.seq;
};

export const appendWeeklyBatch = async (
  store: OperationLogStoreService,
  op: Operation,
  application?: ArchiveApplication,
): Promise<{ appended: boolean; seq: number }> => {
  const existing = await findCommittedBatch(store, op);
  if (existing !== undefined) return { appended: false, seq: existing };
  let seq!: number;
  try {
    const append = async (): Promise<void> => {
      seq = await store.appendWithVectorClockOverwrite(op, 'local');
    };
    if (application) {
      await withStagedRestores([op], new Map([[op.id, application]]), append);
    } else {
      await append();
    }
  } catch (error) {
    const committed = await findCommittedBatch(store, op);
    if (committed === undefined) throw error;
    return { appended: true, seq: committed };
  }
  return { appended: true, seq };
};

const clientForOperation = (
  clients: ClientIdService,
  native: ReturnType<typeof getNativePriorityCapture>,
  identity: WeeklyBatchIdentity | undefined,
): Promise<string> => {
  if (identity) return verifyCommittedClient(clients, identity);
  return native ? loadNativePriorityClient(clients) : clients.getOrGenerateClientId();
};

const prepareNativePriorityPayload = (
  capture: ReturnType<typeof getNativePriorityCapture>,
  payload: Record<string, unknown>,
  clientId: string,
): Record<string, unknown> => {
  if (!capture) return payload;
  const weeklyOutcome = capture.prepare(clientId);
  const task = payload['task'] as { id: string; changes: Partial<Task> };
  return {
    ...payload,
    task: { ...task, changes: { ...task.changes, ...weeklyOutcome.fields } },
    weeklyOutcome,
  };
};

const appendTaskOperation = async (
  store: OperationLogStoreService,
  op: Operation,
  native: ReturnType<typeof getNativePriorityCapture>,
  reserved: boolean,
): Promise<{ appended: boolean; seq: number }> => {
  if (reserved) {
    const appended = await appendWeeklyBatch(store, op);
    try {
      native?.finish(true);
    } catch (error) {
      OpLog.err('OperationLogEffects: Priority projection after commit failed', {
        name: error instanceof Error ? error.name : undefined,
      });
    }
    return appended;
  }
  const seq = await store.appendWithVectorClockOverwrite(op, 'local');
  return { appended: true, seq };
};

export const isEligibleCapture = (action: Action): boolean => {
  if (isReducerRejectedAction(action)) {
    getNativePriorityCapture(action)?.finish(false);
    return false;
  }
  claimCapture(action);
  return true;
};

export const finishFailedCapture = (action: Action): void => {
  getCapture(action)?.finish(false);
  getNativePriorityCapture(action)?.finish(false);
};

export const captureEffectWrite = async (
  action: Action,
  write: (options: Capture['options']) => Promise<void>,
): Promise<void> => {
  const capture = getCapture(action);
  try {
    await write(capture?.options);
    capture?.finish(true);
  } catch (error) {
    finishFailedCapture(action);
    throw error;
  }
};

type OperationWrite = {
  timestamp: number;
  id: string | undefined;
  reserved: boolean;
  hasNativePriority: boolean;
  client: (clients: ClientIdService) => Promise<string>;
  payload: (
    payload: Record<string, unknown>,
    clientId: string,
  ) => Record<string, unknown>;
  append: (
    store: OperationLogStoreService,
    op: Operation,
    tracker: JournalAppendTracker,
  ) => Promise<boolean>;
};

export const writeIdentity = (action: PersistentAction): OperationWrite | undefined => {
  const native = getNativePriorityCapture(action);
  if (native && !native.accepted) {
    native.finish(false);
    return undefined;
  }
  const identity = identityForAction(action);
  const restore = isAcceptedRestoreAction(action)
    ? requireRestoreApplication(action)
    : undefined;
  const archive =
    restore ??
    (isReturnReasonUpdate(action.type, action) ? RETURN_REASON_APPLICATION : undefined);
  const reserved = !!(identity || native);
  return {
    timestamp: identity?.acceptedAtUtc ?? native?.timestamp ?? Date.now(),
    id: identity?.opId ?? native?.id ?? getKrDecisionOperationId(action),
    reserved,
    hasNativePriority: !!native,
    client: (clients: ClientIdService) => clientForOperation(clients, native, identity),
    payload: (payload: Record<string, unknown>, clientId: string) =>
      restore
        ? Object.fromEntries(Object.entries(payload))
        : prepareNativePriorityPayload(native, payload, clientId),
    append: (
      store: OperationLogStoreService,
      op: Operation,
      tracker: JournalAppendTracker,
    ) =>
      journalAppend(tracker, action, op, () =>
        archive
          ? appendWeeklyBatch(store, op, archive)
          : appendTaskOperation(store, op, native, reserved),
      ),
  };
};

export const isPermanentCaptureFailure = (action: Action, error: unknown): boolean => {
  getNativePriorityCapture(action)?.reportFailure();
  return error instanceof PermanentDeferredWriteError;
};
