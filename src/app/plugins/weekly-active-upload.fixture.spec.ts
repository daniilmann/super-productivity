import { TestBed } from '@angular/core/testing';
import { ReducerManager } from '@ngrx/store';
import type { AcceptedRef, WeeklyTaskCommand } from '@super-productivity/plugin-api';
import {
  LAYOUT_FEATURE_NAME,
  layoutReducer,
} from '../core-ui/layout/store/layout.reducer';
import { INBOX_PROJECT } from '../features/project/project.const';
import { DEFAULT_TASK } from '../features/tasks/task.model';
import {
  assertWeeklyActiveOperation,
  isReceiptedWeeklyOutcome,
  type ReceiptedWeeklyOutcome,
} from '../features/tasks/weekly-planning/weekly-active-outcome';
import { readWeeklyCommandReceipt } from '../features/tasks/weekly-planning/weekly-command-receipt';
import { WorkContextType } from '../features/work-context/work-context.model';
import {
  ActionType,
  extractActionPayload,
  OpType,
  type OperationLogEntry,
} from '../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import type { OperationSyncCapable } from '../op-log/sync-providers/provider.interface';
import { createSuperSyncProvider } from '../op-log/sync-providers/super-sync/super-sync';
import { OperationEncryptionService } from '../op-log/sync/operation-encryption.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { allDataWasLoaded } from '../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';
import { withWeeklyDocument } from './weekly-archive-reopen-document.fixture.spec';

const planId = 'snapshot-plan-task';
const priorityId = 'snapshot-priority-task';

type ActiveIntent = Extract<WeeklyTaskCommand, { kind: 'plan' | 'setPriority' }>;
type OriginalWrite = {
  ref: AcceptedRef['ref'];
  entry: OperationLogEntry;
  outcome: ReceiptedWeeklyOutcome;
};

export const uploadLog = (): OperationLogStoreService =>
  TestBed.inject(OperationLogStoreService);

export const decodeSnapshot = async (
  payload: unknown,
  key?: string,
): Promise<unknown> => {
  if (!key) return payload;
  if (typeof payload !== 'string')
    throw new Error('Expected the encrypted snapshot body');
  return TestBed.inject(OperationEncryptionService).decryptPayload(payload, key);
};

export const readAcceptedSnapshot = async (
  author: FuzzDevice,
  opId: string,
  serverSeq: number,
): Promise<unknown> => {
  const { ops } = await author.client.downloadOps(serverSeq - 1, undefined, 1);
  expect(ops).toHaveSize(1);
  const stored = ops.at(0);
  if (!stored) throw new Error('Could not read the accepted snapshot');
  expect(stored.serverSeq).toBe(serverSeq);
  expect(stored.op).toEqual(
    jasmine.objectContaining({
      id: opId,
      clientId: author.clientId,
      opType: 'SYNC_IMPORT',
    }),
  );
  return stored.op.payload;
};

const readOriginal = async (
  intent: ActiveIntent,
  accepted: AcceptedRef,
  clientId: string,
): Promise<OriginalWrite> => {
  const { ref } = accepted;
  const entry = await uploadLog().getOpById(ref.opId);
  if (!entry) throw new Error(`Missing original ${intent.kind} row`);
  const payload = extractActionPayload(entry.op.payload);
  const outcome = assertWeeklyActiveOperation(entry.op.actionType, payload, entry.op);
  if (!isReceiptedWeeklyOutcome(outcome) || outcome.kind !== intent.kind) {
    throw new Error(`Expected a receipted ${intent.kind} outcome`);
  }
  expect(entry.source).toBe('local');
  expect(entry.op).toEqual(
    jasmine.objectContaining({
      id: ref.opId,
      clientId,
      entityId: intent.taskId,
      entityType: 'TASK',
      opType: OpType.Update,
      actionType: ActionType.TASK_SHARED_UPDATE,
    }),
  );
  expect(outcome.operation).toEqual({ opId: ref.opId, clientId });
  expect(outcome.requestId).toBe(intent.requestId);
  const receipt = readWeeklyCommandReceipt(payload['weeklyCommandReceipt']);
  expect(receipt?.resultId).toBe(ref.resultId);
  return { ref, entry, outcome };
};

export const acceptWeeklyWrites = (
  author: FuzzDevice,
): Promise<{
  plan: OriginalWrite;
  priority: OriginalWrite;
}> =>
  withWeeklyDocument(async (api) => {
    const { rows, week } = await api.getWeeklyTaskOverview();
    const planRow = rows.find(({ taskId }) => taskId === planId);
    const priorityRow = rows.find(({ taskId }) => taskId === priorityId);
    if (!planRow || !priorityRow) throw new Error('Expected both ordinary active tasks');
    expect(planRow.state).toBe('backlog');
    expect(planRow.availableActions).toContain('plan');
    expect(priorityRow.state).toBe('backlog');
    expect(priorityRow.availableActions).toContain('setPriority');

    const submit = async (intent: ActiveIntent): Promise<OriginalWrite> => {
      const accepted = await api.sendWeeklyTaskIntent(
        { mode: 'submit', intent },
        intent.requestId,
      );
      if (accepted.state !== 'accepted') {
        throw new Error(`Expected ${intent.kind} acceptance, got ${accepted.state}`);
      }
      return readOriginal(intent, accepted, author.clientId);
    };

    const plan = await submit({
      version: 1,
      kind: 'plan',
      taskId: planId,
      requestId: 'snapshot-plan',
      expectedToken: planRow.lifecycleToken,
      week,
    });
    const priority = await submit({
      version: 1,
      kind: 'setPriority',
      taskId: priorityId,
      requestId: 'snapshot-priority',
      expectedToken: priorityRow.lifecycleToken,
      expectedPriorityToken: priorityRow.priorityToken,
      priority: 1,
    });
    expect(await uploadLog().getUnsynced()).toEqual([plan.entry, priority.entry]);
    const states = await Promise.all(
      [plan, priority].map(({ ref }) => api.getWeeklyTaskSaveState(ref)),
    );
    expect(states.map(({ state }) => state)).toEqual(['pending', 'pending']);
    return { plan, priority };
  });

type WireCalls = Pick<
  FuzzDevice['client'],
  | 'uploadOps'
  | 'downloadOps'
  | 'uploadSnapshot'
  | 'getLastServerSeq'
  | 'setLastServerSeq'
  | 'supportsCausalRepairSnapshots'
>;

type LoopbackConnection = {
  provider: ReturnType<typeof createSuperSyncProvider>;
  dispose: () => Promise<void>;
};

export const connectLoopbackSuperSync = async (
  author: FuzzDevice,
): Promise<LoopbackConnection | undefined> => {
  const karma = Reflect.get(window, '__karma__') as
    | { config: { args?: string[] } }
    | undefined;
  const wallClock = Date.now as jasmine.Spy<typeof Date.now>;
  if (!karma?.config.args?.includes('weekly-active-upload-loopback')) {
    // Let the harness wall clock advance with the clock used to measure RTT.
    const wallStart = Date.now();
    const monotonicStart = performance.now();
    wallClock.and.callFake(
      () => wallStart + Math.floor(performance.now() - monotonicStart),
    );
    return undefined;
  }

  // Keep the NgRx/IndexedDB host fixture and use the app's HTTP provider against
  // a disposable SuperSync account when the local provider suite is available.
  wallClock.and.callThrough();
  const baseUrl = 'http://127.0.0.1:1901';
  const response = await fetch(`${baseUrl}/api/test/create-user`, {
    method: 'POST',
    headers: new Headers([['Content-Type', 'application/json']]),
    body: JSON.stringify({
      email: `test-weekly-active-${crypto.randomUUID()}@e2e.local`,
      password: 'TestPassword123!',
    }),
  });
  if (!response.ok)
    throw new Error(`Create SuperSync test user: HTTP ${String(response.status)}`);
  const account: unknown = await response.json();
  if (
    typeof account !== 'object' ||
    !account ||
    !('token' in account) ||
    typeof account.token !== 'string' ||
    !('userId' in account) ||
    typeof account.userId !== 'number'
  ) {
    throw new Error('Invalid SuperSync test account response');
  }
  const provider = createSuperSyncProvider();
  // Match the encrypted initial credentials of the existing SuperSync E2E setup.
  // Both routes keep this configuration from the initial connection onward.
  await provider.setPrivateCfg({
    baseUrl,
    accessToken: account.token,
    isEncryptionEnabled: true,
    encryptKey: crypto.randomUUID(),
  });
  expect(await provider.isReady()).toBeTrue();
  const wire: WireCalls &
    Pick<
      OperationSyncCapable,
      'getEncryptKey' | 'isEncryptionEnabled' | 'isEncryptionMandatory'
    > = {
    uploadOps: provider.uploadOps.bind(provider),
    downloadOps: provider.downloadOps.bind(provider),
    uploadSnapshot: provider.uploadSnapshot.bind(provider),
    getLastServerSeq: provider.getLastServerSeq.bind(provider),
    setLastServerSeq: provider.setLastServerSeq.bind(provider),
    supportsCausalRepairSnapshots: provider.supportsCausalRepairSnapshots.bind(provider),
    getEncryptKey: provider.getEncryptKey.bind(provider),
    isEncryptionEnabled: provider.isEncryptionEnabled.bind(provider),
    isEncryptionMandatory: provider.isEncryptionMandatory,
  };
  Object.assign(author.client, wire);
  return {
    provider,
    dispose: async () => {
      const cleanup = await fetch(`${baseUrl}/api/test/user/${String(account.userId)}`, {
        method: 'DELETE',
      });
      expect(cleanup.ok).withContext('remove disposable SuperSync account').toBeTrue();
    },
  };
};

export const synchronizeInitialTasks = async (
  harness: SyncFuzzHarness,
  author: FuzzDevice,
): Promise<void> => {
  await author.db.put(STORE_NAMES.CLIENT_ID, author.clientId, SINGLETON_KEY);
  await harness.restart(author);
  TestBed.inject(ReducerManager).addReducer(LAYOUT_FEATURE_NAME, layoutReducer);
  await harness.as(author, async () => {
    await harness.dispatch(allDataWasLoaded());
    for (const id of [planId, priorityId]) {
      await harness.dispatch(
        TaskSharedActions.addTask({
          task: {
            ...DEFAULT_TASK,
            id,
            title: id,
            projectId: INBOX_PROJECT.id,
            created: Date.now(),
          },
          workContextType: WorkContextType.PROJECT,
          workContextId: INBOX_PROJECT.id,
          isAddToBacklog: false,
          isAddToBottom: false,
        }),
      );
    }
  });
  if (!(await harness.sync(author))) {
    throw new Error(`Initial SuperSync failed: ${JSON.stringify(harness.events)}`);
  }
  const { ops } = await author.client.downloadOps(0);
  expect(ops.map(({ op }) => [op.actionType, op.entityId])).toEqual([
    [ActionType.TASK_SHARED_ADD, planId],
    [ActionType.TASK_SHARED_ADD, priorityId],
  ]);
  await harness.as(author, async () => {
    expect(await uploadLog().getUnsynced()).toEqual([]);
    expect(await author.client.getLastServerSeq()).toBeGreaterThan(0);
  });
};
