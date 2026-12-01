import { EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ScannedActionsSubject, Store } from '@ngrx/store';
import type { BatchOperation, BatchUpdateRequest } from '@super-productivity/plugin-api';
import { filter, firstValueFrom } from 'rxjs';
import { ClientIdService } from '../core/util/client-id.service';
import { INBOX_PROJECT } from '../features/project/project.const';
import { selectTaskEntities } from '../features/tasks/store/task.selectors';
import { DEFAULT_TASK, type Task } from '../features/tasks/task.model';
import { getWeekBounds } from '../features/tasks/weekly-planning/week-calendar';
import type { WeeklyPlanning } from '../features/tasks/weekly-planning/weekly-task-state';
import { readFormatOnePlanningForTest } from '../features/tasks/weekly-planning/weekly-task-test-fixtures';
import { WorkContextType } from '../features/work-context/work-context.model';
import { OperationApplierService } from '../op-log/apply/operation-applier.service';
import {
  ActionType,
  OpType,
  type Operation,
  type OperationLogEntry,
} from '../op-log/core/operation.types';
import { isPersistentAction } from '../op-log/core/persistent-action.interface';
import { SINGLETON_KEY, STORE_NAMES } from '../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import {
  type FuzzDevice,
  SyncFuzzHarness,
} from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';
import type { PluginAPI } from './plugin-api';
import { ServerClock } from './save-confirmation/server-clock';
import {
  createWeeklyTaskPluginTestInjector,
  openWeeklyTaskPluginTestApi,
} from './weekly-task-plugin-test-injector';

const PROJECT_ID = INBOX_PROJECT.id;
const TASK_ID = 'task-x';
const TITLE = 'Completed X';
const CUTOFF = Date.parse('2027-01-03T21:00:00Z');
const WEEK = getWeekBounds(CUTOFF - 1, { zone: 'Europe/Moscow', weekStart: 1 });
const ASSIGNMENT = { ...WEEK, assignmentId: 'assignment-x' };
const PLAN_OPERATION = { clientId: 'planner', opId: ASSIGNMENT.assignmentId };
const PLAN_REVISION = {
  rank: { m: 1, idM: PLAN_OPERATION, a: 0, idA: null },
  origin: PLAN_OPERATION,
  acceptedAtUtc: WEEK.startUtc,
  cutoff: 'none',
} as const;

const batch = (): BatchUpdateRequest => ({
  projectId: PROJECT_ID,
  operations: [
    {
      type: 'update',
      taskId: TASK_ID,
      updates: { isDone: true, title: TITLE, notes: '' },
    },
  ],
});

const readTask = async (): Promise<Task> => {
  const entities = await firstValueFrom(TestBed.inject(Store).select(selectTaskEntities));
  const task = entities[TASK_ID];
  if (!task) throw new Error('The task fixture is missing from the Store');
  return task;
};

const readLog = (): Promise<OperationLogEntry[]> =>
  TestBed.inject(OperationLogStoreService).getOpsAfterSeq(0);

const readBatch = ({ payload }: Operation): Record<string, unknown> => {
  if (payload && typeof payload === 'object' && 'actionPayload' in payload) {
    const { actionPayload } = payload;
    if (actionPayload && typeof actionPayload === 'object') {
      return actionPayload as Record<string, unknown>;
    }
  }
  throw new Error('Expected the persisted batch actionPayload envelope');
};

const createOperations = (): BatchOperation[] =>
  Array.from({ length: 50 }, (_, index) => ({
    type: 'create',
    tempId: `temp-${String(index)}`,
    data: { title: `Synthetic task ${String(index)}` },
  }));

describe('public project batch with durable replay', () => {
  let harness: SyncFuzzHarness;
  let source: FuzzDevice;
  let receiver: FuzzDevice;
  let pluginInjector: EnvironmentInjector | undefined;
  let nowInterval: jasmine.Spy<ServerClock['nowInterval']>;
  let devices: FuzzDevice[] = [];

  beforeEach(async () => {
    harness = await SyncFuzzHarness.create();
    devices = harness.devices;
    source = await harness.addDevice('Source');
    receiver = await harness.addDevice('Receiver');
    for (const { db, clientId } of devices) {
      await db.put(STORE_NAMES.CLIENT_ID, clientId, SINGLETON_KEY);
    }
    nowInterval = spyOn(TestBed.inject(ServerClock), 'nowInterval');
  }, 15_000);

  const openPlugin = (writeEnabled: boolean): Promise<PluginAPI> => {
    const injector = createWeeklyTaskPluginTestInjector(
      TestBed.inject(EnvironmentInjector),
      writeEnabled,
    );
    pluginInjector = injector;
    return harness.as(source, () => openWeeklyTaskPluginTestApi(injector));
  };

  afterEach(() => {
    pluginInjector?.destroy();
    for (const { db } of devices) db.close();
    devices = [];
    pluginInjector = undefined;
    SyncFuzzHarness.dispose();
  });

  const setTime = (time: number): void => {
    (Date.now as jasmine.Spy<typeof Date.now>).and.returnValue(time);
  };

  const seed = async (weekly: boolean): Promise<void> => {
    await harness.as(source, () =>
      harness.dispatch(
        TaskSharedActions.addTask({
          task: {
            ...DEFAULT_TASK,
            id: TASK_ID,
            projectId: PROJECT_ID,
            title: 'Open X',
            notes: 'Clear this note',
            created: WEEK.startUtc,
            ...(weekly && {
              weeklyPlanning: {
                format: 1,
                revision: PLAN_REVISION,
                assignment: ASSIGNMENT,
              },
            }),
          },
          workContextType: WorkContextType.PROJECT,
          workContextId: PROJECT_ID,
          isAddToBacklog: false,
          isAddToBottom: false,
        }),
      ),
    );
    receiver.state = structuredClone(source.state);
  };

  const closeAndReplay = async (
    acceptedAt: number,
    weekly: boolean,
  ): Promise<{
    op: Operation;
    payload: Record<string, unknown>;
    local: Task;
    replayed: Task;
  }> => {
    const plugin = await openPlugin(weekly);
    await seed(weekly);
    setTime(weekly ? CUTOFF + 60_000 : acceptedAt);
    nowInterval.and.returnValue({ lowerUtc: acceptedAt, upperUtc: acceptedAt });
    const request = batch();
    const previousLog = await harness.as(source, readLog);
    await harness.as(source, async () => {
      expect((await readTask()).isDone).toBeFalse();
      expect(await plugin.batchUpdateForProject(request)).toEqual({
        success: true,
        createdTaskIds: {},
      });
    });
    const tail = (await harness.as(source, readLog)).slice(previousLog.length);
    expect(tail.length).withContext('one durable write for the public batch').toBe(1);
    const entry = tail.at(0);
    if (!entry) throw new Error('The public batch produced no durable operation');
    const op = entry.op;
    expect(op).toEqual(
      jasmine.objectContaining({
        actionType: ActionType.TASK_SHARED_BATCH_UPDATE_PROJECT,
        opType: OpType.Batch,
        entityType: 'PROJECT',
        entityId: PROJECT_ID,
        clientId: source.clientId,
      }),
    );
    const wireOp = JSON.parse(JSON.stringify(op)) as Operation;
    const payload = readBatch(wireOp);
    const expected = batch();
    expect(readBatch(op)).toEqual(payload);
    expect(payload['operations']).toEqual(expected.operations);
    expect(JSON.stringify(payload['operations'])).toBe(
      JSON.stringify(expected.operations),
    );
    expect(request).toEqual(expected);
    const local = await harness.as(source, readTask);

    setTime(CUTOFF + 86_400_000);
    nowInterval.and.returnValue(undefined);
    const receiverLog = await harness.as(receiver, readLog);
    await harness.as(receiver, async () => {
      const original = await readTask();
      expect(original.isDone).toBeFalse();
      expect(original.title).toBe('Open X');
      nowInterval.calls.reset();
      const result = await TestBed.inject(OperationApplierService).applyOperations([
        wireOp,
      ]);
      expect(result.appliedOps.map(({ id }) => id)).toEqual([op.id]);
    });
    expect(nowInterval)
      .withContext('replay uses the captured outcome')
      .not.toHaveBeenCalled();
    const replayed = await harness.as(receiver, readTask);
    expect(await harness.as(receiver, readLog)).toEqual(receiverLog);
    expect(harness.events).toEqual([]);

    for (const task of [local, replayed]) {
      expect(task.isDone).toBeTrue();
      expect(task.title).toBe(TITLE);
      expect(task.notes).toBe('');
    }
    expect(replayed.doneOn).toBe(local.doneOn);
    expect(replayed.dueDay).toBe(local.dueDay);
    expect(replayed.dueWithTime).toBe(local.dueWithTime);
    return { op, payload, local, replayed };
  };

  for (const [cutoff, acceptedAt, lastReturn] of [
    ['before', CUTOFF - 1, undefined],
    [
      'atOrAfter',
      CUTOFF,
      {
        assignmentId: ASSIGNMENT.assignmentId,
        endUtc: CUTOFF,
        endDate: '2027-01-04',
        zone: WEEK.zone,
      },
    ],
  ] as const) {
    it(`captures a ${cutoff} close and preserves it when replayed after cutoff`, async () => {
      const { op, payload, local, replayed } = await closeAndReplay(acceptedAt, true);
      const operation = { clientId: op.clientId, opId: op.id };
      const planning: WeeklyPlanning = {
        format: 1,
        revision: {
          rank: { m: 2, idM: operation, a: 0, idA: null },
          origin: operation,
          acceptedAtUtc: acceptedAt,
          cutoff,
        },
        ...(lastReturn && { lastReturn }),
      };
      expect(payload['weeklyOutcome'])
        .withContext('durable weeklyOutcome by task ID')
        .toEqual({
          [TASK_ID]: jasmine.objectContaining({
            taskId: TASK_ID,
            kind: 'close',
            origin: 'manual',
            operation,
            requestId: jasmine.stringMatching(/\S/),
            expectedToken: {
              taskId: TASK_ID,
              location: 'active',
              native: [false, null, null],
              revision: PLAN_REVISION,
              assignmentId: ASSIGNMENT.assignmentId,
            },
            extinguishedAssignmentId: ASSIGNMENT.assignmentId,
            acceptedAtUtc: acceptedAt,
            cutoff,
            fields: {
              isDone: true,
              doneOn: acceptedAt,
              wontDoOn: null,
              weeklyPlanning: planning,
            },
          }),
        });
      for (const [side, task] of [
        ['source', local],
        ['receiver', replayed],
      ] as const) {
        const saved = readFormatOnePlanningForTest(task.weeklyPlanning);
        expect(saved).withContext(side).toEqual(planning);
        expect(saved?.assignment).withContext(side).toBeUndefined();
        expect(saved?.lastReturn).withContext(side).toEqual(lastReturn);
        expect(task.doneOn).withContext(side).toBe(acceptedAt);
        expect(task.wontDoOn).withContext(side).toBeUndefined();
      }
    });
  }

  const expectRejectedWithoutWrites = async (
    submit: () => Promise<unknown>,
    context: string,
  ): Promise<void> => {
    const previousLog = await harness.as(source, readLog);
    const original = structuredClone(source.state);
    const dispatched: string[] = [];
    const observer = TestBed.inject(ScannedActionsSubject)
      .pipe(filter(isPersistentAction))
      .subscribe(({ type }) => dispatched.push(type));
    try {
      await harness.as(source, async () => {
        await expectAsync(submit()).withContext(context).toBeRejected();
      });
    } finally {
      observer.unsubscribe();
    }
    expect(dispatched).withContext('persistent dispatches').toEqual([]);
    expect(await harness.as(source, readLog))
      .withContext('durable OPS')
      .toEqual(previousLog);
    expect(source.state).withContext('Store including TASK').toEqual(original);
  };

  const beforeCutoff = { lowerUtc: CUTOFF - 1, upperUtc: CUTOFF - 1 };
  const crossesCutoff = { lowerUtc: CUTOFF - 1, upperUtc: CUTOFF };
  for (const [scenario, writeEnabled, interval] of [
    ['explicit write admission is disabled', false, beforeCutoff],
    ['the trusted interval is unavailable', true, undefined],
    ['the trusted interval crosses cutoff', true, crossesCutoff],
  ] as const) {
    it(`rejects a weekly close with no writes when ${scenario}`, async () => {
      const plugin = await openPlugin(writeEnabled);
      await seed(true);
      setTime(CUTOFF - 1);
      nowInterval.and.returnValue(interval);
      await expectRejectedWithoutWrites(
        () => plugin.batchUpdateForProject(batch()),
        scenario,
      );
    });
  }

  it('reads the active device’s committed ID without changing the legacy cache', async () => {
    const clientIds = TestBed.inject(ClientIdService);
    const cachedId = source.clientId;
    await harness.as(source, async () => {
      expect(await clientIds.loadCommittedClientId()).toBe(cachedId);
      await source.db.put(STORE_NAMES.CLIENT_ID, 'rotated-source', SINGLETON_KEY);
      expect(await clientIds.loadCommittedClientId()).toBe('rotated-source');
      expect(await clientIds.loadClientId()).toBe(cachedId);
      clientIds.clearCache();
      expect(await clientIds.getOrGenerateClientId()).toBe('rotated-source');
      await source.db.delete(STORE_NAMES.CLIENT_ID, SINGLETON_KEY);
      expect(await clientIds.loadCommittedClientId()).toBeNull();
      expect(await clientIds.loadClientId()).toBe('rotated-source');
    });
    await harness.as(receiver, async () => {
      expect(await clientIds.loadCommittedClientId()).toBe(receiver.clientId);
      expect(await clientIds.loadClientId()).toBe(receiver.clientId);
    });
  });

  it('keeps the legacy batch working with weekly write admission disabled', async () => {
    const { payload, local, replayed } = await closeAndReplay(CUTOFF - 1, false);
    expect(payload['weeklyOutcome']).toBeUndefined();
    expect(replayed.weeklyPlanning).toBeUndefined();
    expect(local.weeklyPlanning).toBeUndefined();
    expect(replayed.doneOn).toBeUndefined();
  });

  it('persists 51 legacy operations as ordered chunks of 50 and 1', async () => {
    const plugin = await openPlugin(false);
    await seed(false);
    setTime(CUTOFF - 1);
    const creates = createOperations();
    const updates = batch().operations;
    const previousLog = await harness.as(source, readLog);
    const result = await harness.as(source, () =>
      plugin.batchUpdateForProject({
        projectId: PROJECT_ID,
        operations: [...creates, ...updates],
      }),
    );
    expect(result.success).toBeTrue();
    expect(Object.keys(result.createdTaskIds)).toEqual(
      Array.from({ length: 50 }, (_, index) => `temp-${String(index)}`),
    );
    const tail = (await harness.as(source, readLog)).slice(previousLog.length);
    expect(tail.map(({ op }) => [op.entityType, op.opType, op.entityId])).toEqual([
      ['PROJECT', OpType.Batch, PROJECT_ID],
      ['PROJECT', OpType.Batch, PROJECT_ID],
    ]);
    expect(tail.map(({ op }) => readBatch(op))).toEqual(
      [creates, updates].map((operations) =>
        jasmine.objectContaining({
          operations,
          createdTaskIds: result.createdTaskIds,
          createdTaskTimestamp: CUTOFF - 1,
        }),
      ),
    );
    expect((await harness.as(source, readTask)).title).toBe(TITLE);
  });

  it('rejects a forbidden internal field in operation 51 before any persistent dispatch', async () => {
    const plugin = await openPlugin(true);
    await seed(false);
    setTime(CUTOFF - 1);
    const updates = { title: TITLE, weeklyPlanning: { format: 1 } };
    const operations: BatchOperation[] = [
      ...createOperations(),
      { type: 'update', taskId: TASK_ID, updates },
    ];
    await expectRejectedWithoutWrites(
      () => plugin.batchUpdateForProject({ projectId: PROJECT_ID, operations }),
      'forbidden field in the last operation rejects the whole request',
    );
  });
});
