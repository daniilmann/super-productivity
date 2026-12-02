import { createEnvironmentInjector, type EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { compareVectorClocks, VectorClockComparison } from '@sp/sync-core';
import { of } from 'rxjs';
import { INBOX_PROJECT } from '../features/project/project.const';
import { selectTaskEntities } from '../features/tasks/store/task.selectors';
import { DEFAULT_TASK, type Task } from '../features/tasks/task.model';
import { TaskService } from '../features/tasks/task.service';
import { WeeklyTaskService } from '../features/tasks/weekly-planning/weekly-task.service';
import { WorkContextType } from '../features/work-context/work-context.model';
import { SyncWrapperService } from '../imex/sync/sync-wrapper.service';
import {
  ActionType,
  extractActionPayload,
  isLwwUpdatePayload,
  type OperationLogEntry,
} from '../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { OperationWriteFlushService } from '../op-log/sync/operation-write-flush.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { allDataWasLoaded } from '../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';
import { IS_ONLINE$ } from '../util/is-online.token';
import { ServerClock } from './save-confirmation/server-clock';
import { WeeklyTaskSaveState } from './save-confirmation/weekly-task-save-state';
import { WeeklyTaskCommandRegistry } from './weekly-task-command-registry';
import {
  createForkTaskMethods,
  createWeeklyReadPermit,
  WEEKLY_TASK_PLUGIN_ID,
} from './weekly-task-port';
import { createPriorityWriteScope } from './weekly-priority-write.test-helper';

const taskId = 'follow-up-task';
const originalNote = 'Original note';
const laterNote = 'Independent edit from A';
const lwwUpdate = '[TASK] LWW Update';
const hourMs = 60 * 60_000;

const requireValue = <T>(value: T | undefined, description: string): T => {
  if (value === undefined) throw new Error(`Missing ${description}`);
  return value;
};

const onlyPending = async (): Promise<OperationLogEntry> => {
  const entries = await TestBed.inject(OperationLogStoreService).getUnsynced();
  if (entries.length !== 1)
    throw new Error(`Expected one pending op, got ${String(entries.length)}`);
  return entries[0];
};

describe('ordinary task priority follow-up', () => {
  let harness: SyncFuzzHarness;
  let a: FuzzDevice;
  let z: FuzzDevice;
  let scope: EnvironmentInjector;
  let log: OperationLogStoreService;
  let tasks: TaskService;
  let initialTime: number;

  const readTask = (): Task =>
    requireValue(
      TestBed.inject(Store).selectSignal(selectTaskEntities)()[taskId],
      'task',
    );

  const taskOn = (device: FuzzDevice): Promise<Task> =>
    harness.as(device, () => Promise.resolve(readTask()));

  const sync = async (device: FuzzDevice): Promise<void> => {
    if (!(await harness.sync(device))) throw new Error(JSON.stringify(harness.events));
  };

  const write = (
    device: FuzzDevice,
    changes: Partial<Task>,
  ): Promise<OperationLogEntry> =>
    harness.as(device, async () => {
      await tasks.update(taskId, changes, true);
      await TestBed.inject(OperationWriteFlushService).flushPendingWrites();
      const entry = await onlyPending();
      expect(entry.op.actionType).toBe(ActionType.TASK_SHARED_UPDATE);
      return entry;
    });

  beforeEach(async () => {
    harness = await SyncFuzzHarness.create();
    a = await harness.addDevice('APriorityFollowUp');
    z = await harness.addDevice('ZPriorityFollowUp');
    log = TestBed.inject(OperationLogStoreService);
    scope = createPriorityWriteScope(taskId, true);
    tasks = scope.get(TaskService);
    for (const device of [a, z]) {
      await device.db.put(STORE_NAMES.CLIENT_ID, device.clientId, SINGLETON_KEY);
      await harness.restart(device);
    }
    initialTime = Date.now() + hourMs;
    await harness.as(a, () =>
      harness.dispatch(
        TaskSharedActions.addTask({
          task: {
            ...DEFAULT_TASK,
            id: taskId,
            title: 'Review the task',
            notes: originalNote,
            projectId: INBOX_PROJECT.id,
            created: Date.now(),
            dueWithTime: initialTime,
          },
          workContextType: WorkContextType.PROJECT,
          workContextId: INBOX_PROJECT.id,
          isAddToBacklog: false,
          isAddToBottom: false,
        }),
      ),
    );
    await sync(a);
    await sync(z);
  }, 60_000);

  afterEach(() => {
    scope.destroy();
    for (const device of harness.devices) device.db.close();
    SyncFuzzHarness.dispose();
  });

  it('delivers the original revision after a pending priority patch crosses a later note', async () => {
    const receiptScope = createEnvironmentInjector(
      [
        WeeklyTaskService,
        WeeklyTaskCommandRegistry,
        WeeklyTaskSaveState,
        { provide: IS_ONLINE$, useValue: of(true) },
        { provide: SyncWrapperService, useValue: { syncState$: of('IN_SYNC') } },
      ],
      scope,
    );
    try {
      spyOn(TestBed.inject(ServerClock), 'nowInterval').and.callFake(() => ({
        lowerUtc: Date.now(),
        upperUtc: Date.now(),
      }));
      const plugin = createForkTaskMethods(receiptScope, WEEKLY_TASK_PLUGIN_ID);
      const isCurrent = (): boolean => true;
      const permit = createWeeklyReadPermit(isCurrent);
      harness.tick();
      const { ref, original } = await harness.as(z, async () => {
        await harness.dispatch(allDataWasLoaded());
        const { rows } = await plugin.getWeeklyTaskOverview({}, permit);
        const row = requireValue(
          rows.find((item) => item.taskId === taskId),
          'overview row',
        );
        const request = {
          mode: 'submit',
          intent: {
            version: 1,
            kind: 'setPriority',
            taskId,
            requestId: 'original-priority',
            priority: 1,
            expectedToken: row.lifecycleToken,
            expectedPriorityToken: row.priorityToken,
          },
        } as const;
        const context = plugin.bindWeeklyTaskMessage(request, isCurrent)(isCurrent);
        const reply = await context.runWeeklyIntent(request, (run) => run());
        if (reply.state !== 'accepted')
          throw new Error(`Priority command: ${reply.state}`);
        expect((await plugin.getWeeklyTaskSaveState(reply.ref, permit)).state).toBe(
          'pending',
        );
        return { ref: reply.ref, original: (await onlyPending()).op };
      });
      const origin = { clientId: z.clientId, opId: original.id, generation: 1 };
      expect(ref.opId).toBe(original.id);
      harness.tick();
      const { op: competing } = await write(a, { priority: 3 });
      expect(compareVectorClocks(original.vectorClock, competing.vectorClock)).toBe(
        VectorClockComparison.CONCURRENT,
      );
      expect(competing.timestamp).toBeGreaterThan(original.timestamp);
      await sync(a);

      const upload = z.client.uploadOps.bind(z.client);
      let heldId: string | undefined;
      const outage = 'priority follow-up interrupted before server acceptance';
      const uploadSpy = spyOn(z.client, 'uploadOps').and.callFake(
        async (ops, ...args) => {
          const patch = ops.find(
            ({ actionType, entityId }) => actionType === lwwUpdate && entityId === taskId,
          );
          if (patch) {
            expect(ops.map(({ id }) => id)).toEqual([patch.id]);
            heldId = patch.id;
            throw new Error(outage);
          }
          return upload(ops, ...args);
        },
      );
      expect(await harness.sync(z)).toBeFalse();
      expect(harness.events.map(({ detail }) => detail)).toEqual([
        jasmine.stringContaining(outage),
      ]);
      const { op: held } = await harness.as(z, onlyPending);
      expect(heldId).toBe(held.id);
      expect(held.id).not.toBe(original.id);
      expect(isLwwUpdatePayload(held.payload) && held.payload.lwwUpdateMode).toBe(
        'patch',
      );
      expect(extractActionPayload(held.payload)).toEqual({
        id: taskId,
        priority: 1,
        weeklyFieldOrigins: { priority: origin },
      });
      expect(harness.server.rows.map(({ op }) => op.id)).not.toContain(held.id);
      await harness.as(z, async () => {
        expect((await log.getOpById(original.id))?.rejectedAt).toBeDefined();
        expect((await plugin.getWeeklyTaskSaveState(ref, permit)).state).toBe('failed');
      });

      harness.tick();
      const { op: note } = await write(a, { notes: laterNote });
      expect(extractActionPayload(note.payload)['task']).toEqual({
        id: taskId,
        changes: { notes: laterNote },
      });
      expect(compareVectorClocks(held.vectorClock, note.vectorClock)).toBe(
        VectorClockComparison.CONCURRENT,
      );
      expect(note.timestamp).toBeGreaterThan(held.timestamp);
      await sync(a);
      expect(harness.server.rows.map(({ op }) => op.id)).toContain(note.id);
      expect((await harness.as(z, onlyPending)).op.id).toBe(held.id);

      const download = spyOn(z.client, 'downloadOps').and.callThrough();
      uploadSpy.calls.reset();
      uploadSpy.and.callThrough();
      await sync(z);
      const pages = await Promise.all(
        download.calls.all().map(({ returnValue }) => returnValue),
      );
      expect(pages.flatMap(({ ops }) => ops.map(({ op }) => op.id))).toContain(note.id);
      if (uploadSpy.calls.any()) expect(download).toHaveBeenCalledBefore(uploadSpy);
      await sync(a);

      const expectPair = async (phase: string, device: FuzzDevice): Promise<void> => {
        const { priority, notes, weeklyFieldOrigins } = await taskOn(device);
        expect({ priority, notes, origin: weeklyFieldOrigins?.priority })
          .withContext(`${phase} ${device.name}`)
          .toEqual({ priority: 1, notes: laterNote, origin });
      };
      for (const device of [z, a]) await expectPair('second conflict', device);
      const delivered = harness.server.rows.map(({ op }) => op.id);
      for (const device of [z, a]) {
        await sync(device);
        await expectPair('repeat sync', device);
        expect(await harness.pendingOpCount(device)).toBe(0);
        await harness.restart(device);
        await expectPair('cold hydration', device);
      }
      expect(harness.server.rows.map(({ op }) => op.id)).toEqual(delivered);
      await harness.as(z, async () => {
        expect((await plugin.getWeeklyTaskSaveState(ref, permit)).state).toBe('failed');
        expect(await log.readWeeklyExactUpload(ref.opId)).toBeUndefined();
        const localRows = (await log.getOpsAfterSeq(0)).filter(
          ({ source, op }) => source === 'local' && op.entityId === taskId,
        );
        expect(
          localRows
            .filter(({ op }) => op.actionType === ActionType.TASK_SHARED_UPDATE)
            .map(({ op }) => op.id),
        ).toEqual([original.id]);
        for (const { op } of localRows.filter((entry) =>
          isLwwUpdatePayload(entry.op.payload),
        )) {
          expect(
            extractActionPayload(op.payload)['weeklyCommandReceipt'],
          ).toBeUndefined();
          expect(await log.readWeeklyExactUpload(op.id)).toBeUndefined();
        }
      });
    } finally {
      receiptScope.destroy();
    }
  }, 60_000);

  it('keeps the priority revision when a later ordinary update wins dueWithTime', async () => {
    harness.tick();
    const { op: original } = await write(z, { priority: 1, dueWithTime: undefined });
    expect((await taskOn(z)).dueWithTime).toBeUndefined();
    // This write is still local at the crossing, so OPS retains the explicit clear.
    expect(extractActionPayload(original.payload)['task']).toEqual({
      id: taskId,
      changes: jasmine.objectContaining({ priority: 1, dueWithTime: undefined }),
    });
    harness.tick();
    const laterTime = initialTime + hourMs;
    const { op: competing } = await write(a, { priority: 3, dueWithTime: laterTime });
    expect(compareVectorClocks(original.vectorClock, competing.vectorClock)).toBe(
      VectorClockComparison.CONCURRENT,
    );
    expect(competing.timestamp).toBeGreaterThan(original.timestamp);
    await sync(a);
    await sync(z);
    await sync(a);
    for (const device of [z, a]) {
      const task = await taskOn(device);
      expect(task.dueWithTime).withContext(device.name).toBe(laterTime);
      expect({ priority: task.priority, origin: task.weeklyFieldOrigins?.priority })
        .withContext(device.name)
        .toEqual({
          priority: 1,
          origin: { clientId: z.clientId, opId: original.id, generation: 1 },
        });
    }
  }, 60_000);

  it('keeps both the incoming deadline and the independent priority revision', async () => {
    harness.tick();
    const { op: original } = await write(z, { priority: 1 });
    harness.tick();
    const deadlineDay = '2027-01-19';
    const deadline = await harness.as(a, async () => {
      await harness.dispatch(
        TaskSharedActions.setDeadline({ taskId, deadlineDay, isSkipSnack: true }),
      );
      return (await onlyPending()).op;
    });
    expect(deadline.actionType).toBe(ActionType.TASK_SHARED_SET_DEADLINE);
    expect(compareVectorClocks(original.vectorClock, deadline.vectorClock)).toBe(
      VectorClockComparison.CONCURRENT,
    );
    expect(deadline.timestamp).toBeGreaterThan(original.timestamp);
    await sync(a);
    await sync(z);
    await sync(a);
    for (const device of [z, a]) {
      const task = await taskOn(device);
      expect(task.deadlineDay).withContext(device.name).toBe(deadlineDay);
      expect({ priority: task.priority, origin: task.weeklyFieldOrigins?.priority })
        .withContext(device.name)
        .toEqual({
          priority: 1,
          origin: { clientId: z.clientId, opId: original.id, generation: 1 },
        });
    }
  }, 60_000);

  for (const first of ['A', 'Z'] as const) {
    for (const priority of [1, null] as const) {
      it(`converges on ${String(priority)} when ${first} uploads the first ordinary write`, async () => {
        harness.tick();
        const { op: original } = await write(z, { priority });
        harness.tick();
        const { op: competing } = await write(a, { priority: 3, notes: laterNote });
        expect(compareVectorClocks(original.vectorClock, competing.vectorClock)).toBe(
          VectorClockComparison.CONCURRENT,
        );
        expect(competing.timestamp).toBeGreaterThan(original.timestamp);
        const [sender, receiver] = first === 'A' ? [a, z] : [z, a];
        await sync(sender);
        await sync(receiver);
        await sync(sender);
        for (const device of [z, a]) {
          const task = await taskOn(device);
          expect({
            priority: task.priority,
            notes: task.notes,
            origin: task.weeklyFieldOrigins?.priority,
          })
            .withContext(device.name)
            .toEqual({
              priority,
              notes: laterNote,
              origin: { clientId: z.clientId, opId: original.id, generation: 1 },
            });
        }
      }, 60_000);
    }
  }
});
