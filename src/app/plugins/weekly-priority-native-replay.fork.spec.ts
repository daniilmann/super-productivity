import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Store } from '@ngrx/store';
import type {
  WeeklyIntentReply,
  WeeklyTaskOverviewRow,
} from '@super-productivity/plugin-api';
import { NEVER, of } from 'rxjs';
import { GlobalTrackingIntervalService } from '../core/global-tracking-interval/global-tracking-interval.service';
import { TimeBlockDeleteSidecarService } from '../features/calendar-integration/time-block/time-block-delete-sidecar.service';
import { DeletedTaskIssueSidecarService } from '../features/issue/two-way-sync/deleted-task-issue-sidecar.service';
import { INBOX_PROJECT } from '../features/project/project.const';
import { selectTaskEntities } from '../features/tasks/store/task.selectors';
import { TaskFocusService } from '../features/tasks/task-focus.service';
import { DEFAULT_TASK, type Task } from '../features/tasks/task.model';
import { TaskService } from '../features/tasks/task.service';
import { WEEKLY_TASK_WRITE_ENABLED } from '../features/tasks/weekly-planning/weekly-task-write-gate';
import { WeeklyTaskService } from '../features/tasks/weekly-planning/weekly-task.service';
import { WorkContextType } from '../features/work-context/work-context.model';
import { WorkContextService } from '../features/work-context/work-context.service';
import { SyncWrapperService } from '../imex/sync/sync-wrapper.service';
import { OperationApplierService } from '../op-log/apply/operation-applier.service';
import {
  ActionType,
  extractActionPayload,
  type Operation,
} from '../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { createLWWUpdateOp } from '../op-log/sync/lww-update-op.util';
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

const now = Date.parse('2026-12-30T12:00:00Z');
const completedFor = (state: 'closed' | 'cancelled'): Task => ({
  ...DEFAULT_TASK,
  id: 'terminal-priority',
  title: 'Review the task',
  projectId: INBOX_PROJECT.id,
  isDone: true,
  doneOn: now - 60_000,
  ...(state === 'cancelled' && { wontDoOn: now - 60_000 }),
  priority: 'medium',
  weeklyFieldOrigins: {
    priority: { clientId: 'legacy-device', opId: 'legacy-priority' },
  },
});

describe('regular priority edits after observing a different client', () => {
  for (const state of ['closed', 'cancelled'] as const) {
    it(`keeps the latest priority and receipt through replay and replacement of an active ${state} task`, async () => {
      const completed = completedFor(state);
      const harness = await SyncFuzzHarness.create();
      const author = await harness.addDevice('ZPriorityAuthor');
      const editor = await harness.addDevice('APriorityEditor');
      const observer = await harness.addDevice('MPriorityObserver');
      const scope = createEnvironmentInjector(
        [
          WeeklyTaskService,
          WeeklyTaskCommandRegistry,
          WeeklyTaskSaveState,
          TaskService,
          { provide: Router, useValue: {} },
          { provide: WorkContextService, useValue: {} },
          { provide: TaskFocusService, useValue: {} },
          { provide: DeletedTaskIssueSidecarService, useValue: {} },
          { provide: TimeBlockDeleteSidecarService, useValue: {} },
          { provide: GlobalTrackingIntervalService, useValue: { tick$: NEVER } },
          { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: true },
          { provide: IS_ONLINE$, useValue: of(true) },
          { provide: SyncWrapperService, useValue: { syncState$: of('IN_SYNC') } },
        ],
        TestBed.inject(EnvironmentInjector),
      );
      const store = TestBed.inject(Store);
      const entities = store.selectSignal(selectTaskEntities);
      const log = TestBed.inject(OperationLogStoreService);
      const flush = TestBed.inject(OperationWriteFlushService);
      const plugin = createForkTaskMethods(scope, WEEKLY_TASK_PLUGIN_ID);
      const isCurrent = (): boolean => true;
      const permit = createWeeklyReadPermit(isCurrent);
      const readTask = (): Task => {
        const task = entities()[completed.id];
        if (!task) throw new Error('Expected the active task');
        return task;
      };
      const readRow = async (): Promise<WeeklyTaskOverviewRow> => {
        const { rows } = await plugin.getWeeklyTaskOverview({}, permit);
        const row = rows.find(({ taskId }) => taskId === completed.id);
        if (!row) throw new Error('Expected an active overview row');
        return row;
      };
      const submit = (
        row: WeeklyTaskOverviewRow,
        requestId: string,
      ): Promise<WeeklyIntentReply> => {
        const request = {
          mode: 'submit',
          intent: {
            version: 1,
            kind: 'setPriority',
            taskId: row.taskId,
            requestId,
            priority: 1,
            expectedToken: row.lifecycleToken,
            expectedPriorityToken: row.priorityToken,
          },
        } as const;
        const context = plugin.bindWeeklyTaskMessage(request, isCurrent)(isCurrent);
        return context.runWeeklyIntent(request, (run) => run());
      };
      const sync = async (device: FuzzDevice): Promise<void> => {
        if (!(await harness.sync(device)))
          throw new Error(JSON.stringify(harness.events));
      };

      try {
        (Date.now as jasmine.Spy<typeof Date.now>).and.returnValue(now);
        spyOn(TestBed.inject(ServerClock), 'nowInterval').and.returnValue({
          lowerUtc: now,
          upperUtc: now,
        });
        expect(editor.clientId < author.clientId).toBeTrue();
        for (const device of [author, editor, observer]) {
          await device.db.put(STORE_NAMES.CLIENT_ID, device.clientId, SINGLETON_KEY);
          await harness.restart(device);
        }
        const { ref, first, before } = await harness.as(author, async () => {
          store.dispatch(allDataWasLoaded());
          await harness.dispatch(
            TaskSharedActions.addTask({
              task: structuredClone(completed),
              workContextType: WorkContextType.PROJECT,
              workContextId: completed.projectId,
              isAddToBacklog: false,
              isAddToBottom: false,
            }),
          );
          const row = await readRow();
          expect(row.state).toBe(state);
          expect(row.availableActions).toContain('setPriority');
          const accepted = await submit(row, 'first-priority');
          if (accepted.state !== 'accepted')
            throw new Error('Expected accepted priority');
          expect((await readRow()).lifecycleToken).toBe(row.lifecycleToken);
          return { ref: accepted.ref, first: readTask(), before: row };
        });
        await sync(author);
        await sync(editor);
        await sync(observer);
        const authorSeq = await harness.as(author, async () => {
          expect((await plugin.getWeeklyTaskSaveState(ref, permit)).state).toBe('saved');
          const seq = await log.getLastSeq();
          await expectAsync(submit(before, 'stale-priority')).toBeRejectedWithError(
            'staleTask',
          );
          expect(await log.getLastSeq()).toBe(seq);
          return seq;
        });
        const { latest, entry } = await harness.as(editor, async () => {
          expect(readTask().weeklyFieldOrigins?.priority).toEqual(
            first.weeklyFieldOrigins?.priority,
          );
          const taskService = scope.get(TaskService);
          const start = await log.getLastSeq();
          expect(
            await taskService.update(completed.id, { priority: 2, notes: 'Native edit' }),
          ).toBeTrue();
          expect(await taskService.update(completed.id, { priority: 1 })).toBeTrue();
          await flush.flushPendingWrites();
          const entries = await log.getOpsAfterSeq(start);
          expect(entries.map(({ op }) => op.actionType)).toEqual([
            ActionType.TASK_SHARED_UPDATE,
            ActionType.TASK_SHARED_UPDATE,
          ]);
          const [earlier, nativeEntry] = entries;
          const nativeTask = readTask();
          expect(extractActionPayload(earlier.op.payload)['task']).toEqual({
            id: completed.id,
            changes: {
              priority: 2,
              notes: 'Native edit',
              weeklyFieldOrigins: {
                priority: jasmine.objectContaining({ opId: earlier.op.id }),
              },
            },
          });
          expect(nativeTask.weeklyFieldOrigins?.priority).toEqual(
            jasmine.objectContaining({
              clientId: editor.clientId,
              opId: nativeEntry.op.id,
            }),
          );
          void taskService.update(completed.id, { ...nativeTask, priority: 3 });
          expect(readTask().priority).toBe(1);
          expect(readTask().weeklyFieldOrigins?.priority).toEqual(
            nativeTask.weeklyFieldOrigins?.priority,
          );
          await flush.flushPendingWrites();
          const [dtoEntry] = await log.getOpsAfterSeq(nativeEntry.seq);
          expect(extractActionPayload(dtoEntry.op.payload)['task']).toEqual({
            id: completed.id,
            changes: jasmine.objectContaining({ id: completed.id, notes: 'Native edit' }),
          });
          expect(JSON.stringify(extractActionPayload(dtoEntry.op.payload))).not.toContain(
            'weeklyFieldOrigins',
          );
          return { latest: nativeTask, entry: nativeEntry };
        });
        await sync(editor);
        await sync(author);
        await harness.as(author, async () => {
          const replayed = await log.getOpsAfterSeq(authorSeq);
          expect(replayed.map(({ op }) => op.id))
            .withContext(JSON.stringify(harness.events))
            .toContain(entry.op.id);
          expect(readTask().weeklyFieldOrigins?.priority)
            .withContext(
              JSON.stringify(
                replayed.map(({ op, reducerRejectedAt }) => ({
                  id: op.id,
                  reducerRejectedAt,
                  payload: extractActionPayload(op.payload),
                })),
              ),
            )
            .toEqual(latest.weeklyFieldOrigins?.priority);
          expect(readTask().priority).toBe(1);
          expect(readTask().notes).toBe('Native edit');
          expect((await readRow()).lifecycleToken).toBe(before.lifecycleToken);
          expect(await plugin.getWeeklyTaskSaveState(ref, permit)).toEqual({
            state: 'superseded',
            sync: 'ok',
          });
        });
        await harness.as(observer, async () => {
          expect(readTask().weeklyFieldOrigins?.priority).toEqual(
            first.weeklyFieldOrigins?.priority,
          );
          const replacement = createLWWUpdateOp(
            'TASK',
            completed.id,
            latest,
            editor.clientId,
            entry.op.vectorClock,
            now,
          );
          const operation = JSON.parse(JSON.stringify(replacement)) as Operation;
          const result = await TestBed.inject(OperationApplierService).applyOperations([
            operation,
          ]);
          expect(result.appliedOps).toEqual([operation]);
          expect(readTask().priority).toBe(1);
          expect(readTask().weeklyFieldOrigins?.priority).toEqual(
            latest.weeklyFieldOrigins?.priority,
          );
          expect(readTask().doneOn).toBe(completed.doneOn);
          expect(readTask().wontDoOn).toBe(completed.wontDoOn);
          expect(await plugin.getWeeklyTaskSaveState(ref, permit)).toEqual({
            state: 'unknown',
            sync: 'ok',
          });
        });
      } finally {
        scope.destroy();
        for (const device of [author, editor, observer]) device.db.close();
        SyncFuzzHarness.dispose();
      }
    }, 15_000);
  }
});
