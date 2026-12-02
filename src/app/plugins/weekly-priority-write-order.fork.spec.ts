import type { EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ofType } from '@ngrx/effects';
import { ActionsSubject, Store } from '@ngrx/store';
import { compareVectorClocks, VectorClockComparison } from '@sp/sync-core';
import { firstValueFrom, ReplaySubject } from 'rxjs';
import { PluginLog } from '../core/log';
import { SnackService } from '../core/snack/snack.service';
import { ClientIdService } from '../core/util/client-id.service';
import { PanelTaskChangesService } from '../features/boards/board-panel/panel-task-changes.service';
import { INBOX_PROJECT } from '../features/project/project.const';
import { selectTaskEntities } from '../features/tasks/store/task.selectors';
import { TaskBulkActionService } from '../features/tasks/task-bulk-action.service';
import { DEFAULT_TASK, type Task, type TaskState } from '../features/tasks/task.model';
import { TaskService } from '../features/tasks/task.service';
import {
  compareOperations,
  type WeeklyPriorityOrigin,
} from '../features/tasks/weekly-planning/weekly-task-state';
import { WorkContextType } from '../features/work-context/work-context.model';
import {
  ActionType,
  extractActionPayload,
  type Operation,
} from '../op-log/core/operation.types';
import type { AppStateSnapshot } from '../op-log/core/types/backup.types';
import { SINGLETON_KEY, STORE_NAMES } from '../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { OperationWriteFlushService } from '../op-log/sync/operation-write-flush.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { comparable } from '../op-log/testing/integration/sync-fuzz/sync-fuzz-runner';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';
import { T } from '../t.const';
import { PluginAPI } from './plugin-api';
import { PluginBridgeService } from './plugin-bridge.service';
import { PluginI18nService } from './plugin-i18n.service';

import { createPriorityWriteScope } from './weekly-priority-write.test-helper';

const taskId = 'priority-task';
const readTask = (): Task => {
  const task = TestBed.inject(Store).selectSignal(selectTaskEntities)()[taskId];
  if (!task) throw new Error('Expected the active task');
  return task;
};

const snapshotTask = (snapshot: AppStateSnapshot): Task => {
  const task = (snapshot.task as TaskState).entities[taskId];
  if (!task) throw new Error('Expected the task in the sync snapshot');
  return task;
};

describe('ordinary priority writes', () => {
  let harness: SyncFuzzHarness;
  let a: FuzzDevice;
  let log: OperationLogStoreService;
  let flush: OperationWriteFlushService;
  let scope: EnvironmentInjector | undefined;

  const addTask = (dueDay?: string): Promise<void> =>
    harness.as(a, () =>
      harness.dispatch(
        TaskSharedActions.addTask({
          task: {
            ...DEFAULT_TASK,
            id: taskId,
            title: 'Review the task',
            notes: 'исходная',
            projectId: INBOX_PROJECT.id,
            created: Date.now(),
            ...(dueDay && { dueDay }),
          },
          workContextId: INBOX_PROJECT.id,
          workContextType: WorkContextType.PROJECT,
          isAddToBacklog: false,
          isAddToBottom: false,
        }),
      ),
    );

  const sync = async (device: FuzzDevice): Promise<void> => {
    expect(await harness.sync(device))
      .withContext(JSON.stringify(harness.events))
      .toBeTrue();
  };

  beforeEach(async () => {
    harness = await SyncFuzzHarness.create();
    a = await harness.addDevice('A');
    log = TestBed.inject(OperationLogStoreService);
    flush = TestBed.inject(OperationWriteFlushService);
  });

  afterEach(() => {
    scope?.destroy();
    scope = undefined;
    for (const device of harness.devices) device.db.close();
    SyncFuzzHarness.dispose();
  });

  for (const mixed of [false, true]) {
    it(`converges on the original priority with ${mixed ? 'concurrent note edits' : 'priority-only writes'}`, async () => {
      const z = await harness.addDevice('Z');
      scope = createPriorityWriteScope(taskId, true);
      const tasks = scope.get(TaskService);
      await addTask();
      await sync(a);
      await sync(z);
      const base = await harness.syncedState(a);
      expect(comparable(await harness.syncedState(z))).toEqual(comparable(base));

      const write = (
        device: FuzzDevice,
        changes: Partial<Task>,
      ): Promise<{ op: Operation; origin: WeeklyPriorityOrigin; start: number }> =>
        harness.as(device, async () => {
          await device.db.put(STORE_NAMES.CLIENT_ID, device.clientId, SINGLETON_KEY);
          const start = await log.getLastSeq();
          await tasks.update(taskId, changes);
          await flush.flushPendingWrites();
          const entries = await log.getOpsAfterSeq(start);
          expect(entries.map(({ op }) => op.actionType)).toEqual([
            ActionType.TASK_SHARED_UPDATE,
          ]);
          const entry = entries.at(0);
          if (!entry) throw new Error('Expected the original TASK operation');
          const origin = readTask().weeklyFieldOrigins?.priority;
          if (!origin) throw new Error('Expected the original priority origin');
          expect(origin).toEqual({
            clientId: device.clientId,
            opId: entry.op.id,
            generation: 1,
          });
          expect(readTask().priority).toBe(changes.priority);
          return { op: entry.op, origin, start };
        });

      harness.tick();
      const first = await write(z, { priority: 1, ...(mixed && { notes: 'заметка Z' }) });
      harness.tick();
      const later = await write(a, { priority: 3, ...(mixed && { notes: 'заметка A' }) });
      expect(compareOperations(first.origin, later.origin)).toBeGreaterThan(0);
      expect(later.op.timestamp).toBeGreaterThan(first.op.timestamp);
      expect(compareVectorClocks(first.op.vectorClock, later.op.vectorClock)).toBe(
        VectorClockComparison.CONCURRENT,
      );

      const serverStart = harness.server.rows.length;
      await sync(a);
      expect(harness.server.rows.slice(serverStart).map(({ op }) => op.id)).toEqual([
        later.op.id,
      ]);
      expect(await harness.pendingOpCount(z)).toBe(1);
      const download = spyOn(z.client, 'downloadOps').and.callThrough();
      const upload = spyOn(z.client, 'uploadOps').and.callThrough();
      await sync(z);
      const pages = await Promise.all(
        download.calls.all().map(({ returnValue }) => returnValue),
      );
      expect(pages.flatMap(({ ops }) => ops.map(({ op }) => op.id))).toContain(
        later.op.id,
      );
      if (upload.calls.any()) expect(download).toHaveBeenCalledBefore(upload);
      await sync(a);

      const baseTask = snapshotTask(base);
      const expectedTask: Task = {
        ...baseTask,
        priority: 1,
        weeklyFieldOrigins: { ...baseTask.weeklyFieldOrigins, priority: first.origin },
        notes: mixed ? 'заметка A' : baseTask.notes,
      };
      const expected = structuredClone(base);
      (expected.task as TaskState).entities[taskId] = expectedTask;

      const expectSnapshots = async (phase: string): Promise<void> => {
        for (const device of [a, z]) {
          const snapshot = await harness.syncedState(device);
          expect(snapshotTask(snapshot).notes)
            .withContext(`${phase} ${device.name} notes`)
            .toBe(expectedTask.notes);
          expect(snapshotTask(snapshot).priority)
            .withContext(`${phase} ${device.name} priority`)
            .toBe(1);
          expect(snapshotTask(snapshot).weeklyFieldOrigins?.priority)
            .withContext(`${phase} ${device.name} original priority`)
            .toEqual(first.origin);
          expect(comparable(snapshot))
            .withContext(`${phase} ${device.name} sync snapshot`)
            .toEqual(comparable(expected));
        }
      };
      await expectSnapshots('after conflict');
      const serverAfterConflict = harness.server.rows.length;
      for (const device of [z, a]) await sync(device);
      expect(harness.server.rows.length).toBe(serverAfterConflict);
      await expectSnapshots('after repeat sync');

      for (const [device, original] of [
        [a, later],
        [z, first],
      ] as const) {
        expect(await harness.pendingOpCount(device)).toBe(0);
        await harness.restart(device);
        await harness.as(device, async () => {
          const entries = await log.getOpsAfterSeq(original.start);
          const newWrites = entries.filter(
            ({ op, source }) =>
              source === 'local' &&
              op.actionType === ActionType.TASK_SHARED_UPDATE &&
              op.entityId === taskId &&
              op.id !== original.op.id,
          );
          expect(newWrites.map(({ op }) => op.id))
            .withContext(device.name)
            .toEqual([]);
        });
      }
      await expectSnapshots('after restart and replay');
    }, 60_000);
  }

  for (const enabled of [false, true]) {
    it(`preserves synchronous update order while the client ID is pending (gate ${String(enabled)})`, async () => {
      const clientIds = TestBed.inject(ClientIdService);
      const pendingId = new ReplaySubject<string>(1);
      spyOn(clientIds, 'loadCommittedClientId').and.returnValue(
        firstValueFrom(pendingId),
      );
      scope = createPriorityWriteScope(taskId, enabled);
      const tasks = scope.get(TaskService);
      await addTask();

      await harness.as(a, async () => {
        const start = await log.getLastSeq();
        const dispatchedNotes: (string | undefined)[] = [];
        const actions = TestBed.inject(ActionsSubject)
          .pipe(ofType(TaskSharedActions.updateTask))
          .subscribe(({ task }) => dispatchedNotes.push(task.changes.notes));
        try {
          const first = tasks.update(taskId, { priority: 1, notes: 'ранняя' });
          const second = tasks.update(taskId, { notes: 'поздняя' });
          expect(first).withContext('first ordinary update result').toBeUndefined();
          expect(second).withContext('second ordinary update result').toBeUndefined();
          expect(readTask().notes).toBe('поздняя');
          expect(dispatchedNotes)
            .withContext('before the client ID resolves')
            .toEqual(['ранняя', 'поздняя']);

          pendingId.next(a.clientId);
          await first;
          await second;
          await flush.flushPendingWrites();
          expect(dispatchedNotes)
            .withContext('after the client ID resolves')
            .toEqual(['ранняя', 'поздняя']);
          expect(readTask().notes).withContext('final Store value').toBe('поздняя');
          const entries = await log.getOpsAfterSeq(start);
          expect(entries.map(({ op }) => op.actionType)).toEqual([
            ActionType.TASK_SHARED_UPDATE,
            ActionType.TASK_SHARED_UPDATE,
          ]);
          expect(
            entries.map(({ op }) => extractActionPayload(op.payload)['task']),
          ).toEqual([
            { id: taskId, changes: jasmine.objectContaining({ notes: 'ранняя' }) },
            { id: taskId, changes: { notes: 'поздняя' } },
          ]);
        } finally {
          actions.unsubscribe();
          pendingId.next(a.clientId);
          pendingId.complete();
        }
      });
    });
  }

  it('records an available client ID with the original operation', async () => {
    scope = createPriorityWriteScope(taskId, true);
    const tasks = scope.get(TaskService);
    await addTask();
    await harness.as(a, async () => {
      await a.db.put(STORE_NAMES.CLIENT_ID, a.clientId, SINGLETON_KEY);
      const start = await log.getLastSeq();
      await tasks.update(taskId, { priority: 1, notes: 'ранняя' });
      await tasks.update(taskId, { notes: 'поздняя' });
      await flush.flushPendingWrites();
      const entries = await log.getOpsAfterSeq(start);
      const original = entries.at(0);
      if (!original) throw new Error('Expected the original TASK operation');
      expect(entries.map(({ op }) => op.actionType)).toEqual([
        ActionType.TASK_SHARED_UPDATE,
        ActionType.TASK_SHARED_UPDATE,
      ]);
      const origin = { clientId: a.clientId, opId: original.op.id, generation: 1 };
      expect(extractActionPayload(original.op.payload)['task']).toEqual({
        id: taskId,
        changes: {
          priority: 1,
          notes: 'ранняя',
          weeklyFieldOrigins: { priority: origin },
        },
      });
      expect(readTask().priority).toBe(1);
      expect(readTask().weeklyFieldOrigins?.priority).toEqual(origin);
      expect(readTask().notes).toBe('поздняя');
    });
  });

  describe('when local client identity cannot be read', () => {
    let snack: jasmine.Spy<SnackService['open']>;
    let readClientId: jasmine.Spy<ClientIdService['getOrGenerateClientId']>;
    let refusalScope: EnvironmentInjector;

    beforeEach(async () => {
      await addTask('2027-01-15');
      // The committed read returns null on database failure. The fallback
      // propagates that failure to the real origin-capture path.
      readClientId = jasmine
        .createSpy<ClientIdService['getOrGenerateClientId']>()
        .and.rejectWith(new DOMException('Client ID read failed', 'UnknownError'));
      refusalScope = createPriorityWriteScope(taskId, true, {
        loadCommittedClientId: () => Promise.resolve(null),
        getOrGenerateClientId: readClientId,
      });
      scope = refusalScope;
      snack = spyOn(TestBed.inject(SnackService), 'open').and.callThrough();
    });

    const observeRefusal = async (invoke: () => Promise<void>): Promise<void> => {
      await harness.as(a, async () => {
        const before = readTask();
        const start = await log.getLastSeq();
        await invoke();
        await flush.flushPendingWrites();
        expect(readClientId).toHaveBeenCalledTimes(1);
        expect(snack).toHaveBeenCalledWith({
          type: 'ERROR',
          msg: T.GLOBAL_SNACK.ACTION_REJECTED,
        });
        expect(readTask()).toEqual(before);
        expect((await log.getOpsAfterSeq(start)).map(({ op }) => op.actionType)).toEqual(
          [],
        );
      });
    };

    it('does not resolve a failed plugin update as applied', async () => {
      const plugin = new PluginAPI(
        { theme: 'light', platform: 'web', appVersion: '1.0.0', isDev: false },
        'task-editor',
        refusalScope.get(PluginBridgeService),
        refusalScope.get(PluginI18nService),
      );
      const pluginLog = spyOn(PluginLog, 'log').and.callThrough();
      await observeRefusal(async () => {
        // The JavaScript API forwards priority alongside the declared notes field.
        const update = { priority: 1, notes: 'ранняя' } as const;
        await expectAsync(plugin.updateTask(taskId, update)).toBeRejected();
        expect(pluginLog).not.toHaveBeenCalledWith(
          'PluginBridge: Task updated successfully',
          { taskId },
        );
      });
    });

    it('does not count the rejected bulk task as updated', async () => {
      const bulk = refusalScope.get(TaskBulkActionService);
      await observeRefusal(async () => {
        await Promise.allSettled([bulk.setPriority(1)]);
        expect(snack).not.toHaveBeenCalledWith(
          jasmine.objectContaining({
            type: 'SUCCESS',
            translateParams: jasmine.objectContaining({ count: 1 }),
          }),
        );
      });
    });

    it('does not unschedule after the board patch was rejected', async () => {
      const board = refusalScope.get(PanelTaskChangesService);
      await observeRefusal(async () => {
        const before = readTask();
        expect(before.dueDay).toBe('2027-01-15');
        await Promise.allSettled([
          board.applyTaskChanges(before, {
            priority: 1,
            isDone: true,
            isUnschedule: true,
          }),
        ]);
        expect(readTask().dueDay).toBe(before.dueDay);
      });
    });
  });
});
