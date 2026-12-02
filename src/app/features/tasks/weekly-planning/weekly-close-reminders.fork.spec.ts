import {
  createEnvironmentInjector,
  DestroyRef,
  EnvironmentInjector,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Store } from '@ngrx/store';
import { EMPTY, firstValueFrom } from 'rxjs';
import { GlobalTrackingIntervalService } from '../../../core/global-tracking-interval/global-tracking-interval.service';
import { OperationApplierService } from '../../../op-log/apply/operation-applier.service';
import { ActionType, OpType, type Operation } from '../../../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../../../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../../../op-log/persistence/operation-log-store.service';
import { OperationWriteFlushService } from '../../../op-log/sync/operation-write-flush.service';
import { SyncFuzzHarness } from '../../../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { allDataWasLoaded } from '../../../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import { LocaleDatePipe } from '../../../ui/pipes/locale-date.pipe';
import { TimeBlockDeleteSidecarService } from '../../calendar-integration/time-block/time-block-delete-sidecar.service';
import { DeletedTaskIssueSidecarService } from '../../issue/two-way-sync/deleted-task-issue-sidecar.service';
import { INBOX_PROJECT } from '../../project/project.const';
import { WorkContextType } from '../../work-context/work-context.model';
import { WorkContextService } from '../../work-context/work-context.service';
import { TaskReminderEffects } from '../store/task-reminder.effects';
import { selectTaskEntities } from '../store/task.selectors';
import { TaskFocusService } from '../task-focus.service';
import { TaskMultiSelectService } from '../task-multi-select.service';
import { DEFAULT_TASK, type Task } from '../task.model';
import { TaskService } from '../task.service';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { WeeklyTaskService } from './weekly-task.service';

const assignment = {
  assignmentId: 'current-week',
  startUtc: Date.parse('2026-12-27T21:00:00Z'),
  endUtc: Date.parse('2027-01-03T21:00:00Z'),
  endDate: '2027-01-04',
  zone: 'Europe/Moscow',
};
const origin = { clientId: 'planning-device', opId: assignment.assignmentId };
const scheduledTimes = {
  dueWithTime: Date.parse('2026-12-31T12:00:00Z'),
  deadlineWithTime: Date.parse('2027-01-01T12:00:00Z'),
};
const openTask: Task = {
  ...DEFAULT_TASK,
  id: 'weekly-task-with-reminders',
  title: 'Review the weekly plan',
  projectId: INBOX_PROJECT.id,
  created: assignment.startUtc,
  ...scheduledTimes,
  remindAt: Date.parse('2026-12-31T11:00:00Z'),
  deadlineRemindAt: Date.parse('2027-01-01T11:00:00Z'),
  weeklyPlanning: {
    format: 1,
    revision: {
      rank: { m: 1, idM: origin, a: 0, idA: null },
      origin,
      acceptedAtUtc: assignment.startUtc,
      cutoff: 'none',
    },
    assignment,
  },
};

const readTask = async (): Promise<Task> => {
  const task = (await firstValueFrom(TestBed.inject(Store).select(selectTaskEntities)))[
    openTask.id
  ];
  if (!task) throw new Error('Expected the task in the active store');
  return task;
};

describe('manual weekly close with task and deadline reminders', () => {
  it('captures one close and replays its reminder cleanup without local writes', async () => {
    const harness = await SyncFuzzHarness.create();
    const source = await harness.addDevice('Source');
    const receiver = await harness.addDevice('Receiver');
    const injector = createEnvironmentInjector(
      [
        TaskReminderEffects,
        TaskService,
        TaskFocusService,
        TaskMultiSelectService,
        DeletedTaskIssueSidecarService,
        TimeBlockDeleteSidecarService,
        WeeklyTaskService,
        LocaleDatePipe,
        { provide: Router, useValue: { url: '/' } },
        { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: true },
        { provide: GlobalTrackingIntervalService, useValue: { tick$: EMPTY } },
        {
          provide: WorkContextService,
          useValue: { startableTasksForActiveContext: signal<Task[]>([]) },
        },
      ],
      TestBed.inject(EnvironmentInjector),
    );

    try {
      injector
        .get(TaskReminderEffects)
        .unscheduleDoneTask$.pipe(takeUntilDestroyed(injector.get(DestroyRef)))
        .subscribe();

      const acceptedAt = Date.parse('2026-12-30T12:00:00Z');
      const deliveredAt = Date.parse('2027-01-05T12:00:00Z');
      const wallClock = Date.now as jasmine.Spy<typeof Date.now>;
      wallClock.and.returnValue(acceptedAt - 60_000);
      const serverClock = spyOn(TestBed.inject(ServerClock), 'nowInterval');
      serverClock.and.returnValue({ lowerUtc: acceptedAt, upperUtc: acceptedAt });
      await source.db.put(STORE_NAMES.CLIENT_ID, source.clientId, SINGLETON_KEY);
      await harness.as(source, async () => {
        TestBed.inject(Store).dispatch(allDataWasLoaded());
        await harness.dispatch(
          TaskSharedActions.addTask({
            task: structuredClone(openTask),
            workContextType: WorkContextType.PROJECT,
            workContextId: openTask.projectId,
            isAddToBacklog: false,
            isAddToBottom: false,
          }),
        );
      });
      receiver.state = structuredClone(source.state);
      await harness.restart(source);

      const log = TestBed.inject(OperationLogStoreService);
      const flush = TestBed.inject(OperationWriteFlushService);
      const { closedTask, acceptedOp } = await harness.as(source, async () => {
        TestBed.inject(Store).dispatch(allDataWasLoaded());
        expect(await readTask()).toEqual(jasmine.objectContaining(openTask));
        const weeklyTasks = injector.get(WeeklyTaskService);
        const { rows } = await weeklyTasks.readOverview();
        const row = rows.find(({ taskId }) => taskId === openTask.id);
        if (!row) throw new Error('Expected the task in the weekly overview');
        const beforeCloseSeq = await log.getLastSeq();
        const { opId } = await weeklyTasks.executeActiveLifecycle({
          kind: 'close',
          taskId: openTask.id,
          requestId: 'close-with-reminders',
          expectedToken: row.lifecycleToken,
        });

        // The local reminder effect dispatches synchronously from the Store selector.
        await flush.flushPendingWrites();
        const entries = await log.getOpsAfterSeq(beforeCloseSeq);
        expect(entries.length)
          .withContext(entries.map(({ op }) => op.actionType).join(', '))
          .toBe(1);
        const entry = await log.getOpById(opId);
        if (!entry) throw new Error('Expected the accepted close in the operation log');
        expect(entry.source).toBe('local');
        expect(entry.op).toEqual(
          jasmine.objectContaining({
            actionType: ActionType.TASK_SHARED_UPDATE,
            clientId: source.clientId,
            entityType: 'TASK',
            entityId: openTask.id,
            opType: OpType.Update,
          }),
        );
        expect(entry.op.timestamp).toBe(acceptedAt);

        const closed = await readTask();
        expect(closed.isDone).toBeTrue();
        expect(closed.doneOn).toBe(acceptedAt);
        expect(closed).toEqual(jasmine.objectContaining(scheduledTimes));
        expect(closed.remindAt).toBeUndefined();
        expect(closed.deadlineRemindAt).toBeUndefined();
        return {
          closedTask: closed,
          acceptedOp: JSON.parse(JSON.stringify(entry.op)) as Operation,
        };
      });

      wallClock.and.returnValue(deliveredAt);
      serverClock.and.returnValue({ lowerUtc: deliveredAt, upperUtc: deliveredAt });
      await harness.as(receiver, async () => {
        expect(await readTask()).toEqual(jasmine.objectContaining(openTask));
        const result = await TestBed.inject(OperationApplierService).applyOperations([
          acceptedOp,
        ]);
        expect(result.appliedOps.map(({ id }) => id)).toEqual([acceptedOp.id]);
        expect(result.reducerFailures ?? []).toEqual([]);
        await flush.flushPendingWrites();
        expect(await log.getOpsAfterSeq(0)).toEqual([]);

        const replayed = await readTask();
        expect(replayed.isDone).toBeTrue();
        expect(replayed.doneOn).toBe(acceptedAt);
        expect(replayed.weeklyPlanning).toEqual(closedTask.weeklyPlanning);
        expect(replayed).toEqual(jasmine.objectContaining(scheduledTimes));
        expect(replayed.remindAt).toBeUndefined();
        expect(replayed.deadlineRemindAt).toBeUndefined();
      });
    } finally {
      injector.destroy();
      source.db.close();
      receiver.db.close();
      SyncFuzzHarness.dispose();
    }
  }, 15_000);
});
