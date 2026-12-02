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
import {
  ActionType,
  extractActionPayload,
  OpType,
} from '../../../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../../../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../../../op-log/persistence/operation-log-store.service';
import { OperationWriteFlushService } from '../../../op-log/sync/operation-write-flush.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../../../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { allDataWasLoaded } from '../../../root-store/meta/all-data-was-loaded.actions';
import { LocaleDatePipe } from '../../../ui/pipes/locale-date.pipe';
import { TimeBlockDeleteSidecarService } from '../../calendar-integration/time-block/time-block-delete-sidecar.service';
import { DeletedTaskIssueSidecarService } from '../../issue/two-way-sync/deleted-task-issue-sidecar.service';
import { INBOX_PROJECT } from '../../project/project.const';
import { WorkContextType } from '../../work-context/work-context.model';
import { WorkContextService } from '../../work-context/work-context.service';
import { TaskReminderEffects } from '../store/task-reminder.effects';
import { selectAllTasks } from '../store/task.selectors';
import { TaskFocusService } from '../task-focus.service';
import { TaskMultiSelectService } from '../task-multi-select.service';
import type { Task } from '../task.model';
import { TaskService } from '../task.service';
import { isKnownWeeklyPlanning } from './weekly-task-state';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { WeeklyTaskService } from './weekly-task.service';

const planAt = Date.parse('2026-12-30T12:00:00Z');
const endUtc = Date.parse('2027-01-03T21:00:00Z');
const reopenAt = Date.parse('2027-01-05T12:00:00Z');
const schedule = {
  dueWithTime: Date.parse('2027-01-06T12:00:00Z'),
  deadlineWithTime: Date.parse('2027-01-07T12:00:00Z'),
};
const reminders = {
  remindAt: schedule.dueWithTime - 3_600_000,
  deadlineRemindAt: schedule.deadlineWithTime - 3_600_000,
};

const readSingleTask = async (id: string): Promise<Task> => {
  const tasks = await firstValueFrom(TestBed.inject(Store).select(selectAllTasks));
  expect(tasks.map((task) => task.id)).toEqual([id]);
  const task = tasks.find((candidate) => candidate.id === id);
  if (!task) throw new Error('Expected the original task in the active store');
  return task;
};

const runTaskIntent = async (
  intent: (() => void) | (() => Promise<unknown>),
): Promise<void> => {
  await intent();
  await TestBed.inject(OperationWriteFlushService).flushPendingWrites();
};

describe('native weekly task close and reopen', () => {
  let device: FuzzDevice | undefined;
  let injector: EnvironmentInjector | undefined;

  afterEach(() => {
    injector?.destroy();
    injector = undefined;
    device?.db.close();
    device = undefined;
    SyncFuzzHarness.dispose();
  });

  const setup = async (
    writeEnabled: boolean,
  ): Promise<{
    harness: SyncFuzzHarness;
    source: FuzzDevice;
    nativeTasks: TaskService;
    weeklyTasks: WeeklyTaskService;
    setTime: (nowUtc: number, wallUtc?: number) => void;
  }> => {
    const harness = await SyncFuzzHarness.create();
    const source = await harness.addDevice('Native');
    device = source;
    await source.db.put(STORE_NAMES.CLIENT_ID, source.clientId, SINGLETON_KEY);
    await harness.restart(source);

    injector = createEnvironmentInjector(
      [
        TaskService,
        TaskReminderEffects,
        TaskFocusService,
        TaskMultiSelectService,
        DeletedTaskIssueSidecarService,
        TimeBlockDeleteSidecarService,
        WeeklyTaskService,
        LocaleDatePipe,
        { provide: Router, useValue: { url: '/' } },
        { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: writeEnabled },
        { provide: GlobalTrackingIntervalService, useValue: { tick$: EMPTY } },
        {
          provide: WorkContextService,
          useValue: {
            activeWorkContextId: INBOX_PROJECT.id,
            activeWorkContextType: WorkContextType.PROJECT,
            startableTasksForActiveContext: signal<Task[]>([]),
          },
        },
      ],
      TestBed.inject(EnvironmentInjector),
    );
    injector
      .get(TaskReminderEffects)
      .unscheduleDoneTask$.pipe(takeUntilDestroyed(injector.get(DestroyRef)))
      .subscribe();

    const serverClock = spyOn(TestBed.inject(ServerClock), 'nowInterval');
    const wallClock = Date.now as jasmine.Spy<typeof Date.now>;
    const setTime = (nowUtc: number, wallUtc = nowUtc): void => {
      wallClock.and.returnValue(wallUtc);
      serverClock.and.returnValue({ lowerUtc: nowUtc, upperUtc: nowUtc });
    };
    return {
      harness,
      source,
      nativeTasks: injector.get(TaskService),
      weeklyTasks: injector.get(WeeklyTaskService),
      setTime,
    };
  };

  it('records a close at the weekly boundary and reopens the same task with the saved return', async () => {
    const { harness, source, nativeTasks, weeklyTasks, setTime } = await setup(true);
    const log = TestBed.inject(OperationLogStoreService);

    await harness.as(source, async () => {
      TestBed.inject(Store).dispatch(allDataWasLoaded());
      setTime(planAt);
      const taskId = nativeTasks.add('Review the weekly plan', false, {
        ...schedule,
        ...reminders,
      });
      const overview = await weeklyTasks.readOverview();
      const row = overview.rows.find((candidate) => candidate.taskId === taskId);
      if (!row) throw new Error('Expected the new task in the weekly overview');
      const plan = await weeklyTasks.executeActiveLifecycle({
        kind: 'plan',
        taskId,
        week: overview.week,
        requestId: 'native-task-plan',
        expectedToken: row.lifecycleToken,
      });
      const planned = await readSingleTask(taskId);
      const assignment = isKnownWeeklyPlanning(planned.weeklyPlanning)
        ? planned.weeklyPlanning.assignment
        : undefined;
      if (!assignment)
        throw new Error('Expected a saved assignment from the weekly plan');
      const returnFact = {
        assignmentId: plan.opId,
        endUtc,
        endDate: '2027-01-04',
        zone: 'Europe/Moscow',
      };
      expect(assignment).toEqual(jasmine.objectContaining(returnFact));
      expect(planned).toEqual(jasmine.objectContaining(reminders));
      const planEntry = await log.getOpById(plan.opId);
      if (!planEntry) throw new Error('Expected the plan in the operation log');

      const expectTransition = async (
        since: number,
        kind: 'close' | 'reopen',
        acceptedAtUtc: number,
      ): Promise<void> => {
        const entries = await log.getOpsAfterSeq(since);
        const isDone = kind === 'close';
        const actionTypes = entries.map(({ op }) => op.actionType);
        expect(actionTypes)
          .withContext(`operations for ${kind}`)
          .toEqual([ActionType.TASK_SHARED_UPDATE]);
        const entry = entries.at(0);
        expect(entry?.source).toBe('local');
        expect(entry?.op).toEqual(
          jasmine.objectContaining({
            clientId: source.clientId,
            entityType: 'TASK',
            entityId: taskId,
            opType: OpType.Update,
            timestamp: acceptedAtUtc,
          }),
        );
        const payload = entry && extractActionPayload(entry.op.payload);
        expect(payload?.['weeklyOutcome'])
          .withContext(`weeklyOutcome for ${kind}`)
          .toEqual(
            jasmine.objectContaining({
              kind,
              origin: 'manual',
              taskId,
              acceptedAtUtc,
              cutoff: isDone ? 'atOrAfter' : 'none',
              extinguishedAssignmentId: isDone ? plan.opId : null,
              fields: jasmine.objectContaining({
                isDone,
                doneOn: isDone ? acceptedAtUtc : null,
                weeklyPlanning: jasmine.objectContaining({ lastReturn: returnFact }),
              }),
            }),
          );
      };

      setTime(endUtc, endUtc - 60_000);
      const close = nativeTasks.setDone.bind(nativeTasks, taskId);
      await runTaskIntent(close);
      const closed = await readSingleTask(taskId);
      expect(closed.isDone).toBeTrue();
      expect(closed.doneOn).toBe(endUtc);
      expect(closed.remindAt).toBeUndefined();
      expect(closed.deadlineRemindAt).toBeUndefined();
      expect(closed).toEqual(jasmine.objectContaining(schedule));
      await expectTransition(planEntry.seq, 'close', endUtc);

      const afterCloseSeq = await log.getLastSeq();
      setTime(endUtc + 60_000);
      await runTaskIntent(close);
      const repeatedClose = await log.getOpsAfterSeq(afterCloseSeq);
      expect(repeatedClose.map(({ op }) => op.actionType))
        .withContext('repeated close')
        .toEqual([]);
      const stillClosed = await readSingleTask(taskId);
      expect(stillClosed.doneOn).toBe(closed.doneOn);
      expect(stillClosed.weeklyPlanning).toEqual(closed.weeklyPlanning);

      const beforeReopenSeq = await log.getLastSeq();
      setTime(reopenAt);
      await runTaskIntent(nativeTasks.setUnDone.bind(nativeTasks, taskId));
      await expectTransition(beforeReopenSeq, 'reopen', reopenAt);

      const reopened = await readSingleTask(taskId);
      expect(reopened.isDone).toBeFalse();
      expect(reopened.doneOn).toBeUndefined();
      expect(reopened.wontDoOn).toBeUndefined();
      expect(reopened.remindAt).toBeUndefined();
      expect(reopened.deadlineRemindAt).toBeUndefined();
      const planning = isKnownWeeklyPlanning(reopened.weeklyPlanning)
        ? reopened.weeklyPlanning
        : undefined;
      expect(planning?.lastReturn)
        .withContext('saved return after reopen')
        .toEqual(returnFact);
      expect(planning?.assignment)
        .withContext('old assignment after reopen')
        .toBeUndefined();
      const reopenedOverview = await weeklyTasks.readOverview();
      expect(
        reopenedOverview.rows.find((candidate) => candidate.taskId === taskId)?.state,
      ).toBe('backlog');
    });
  }, 15_000);

  it('still closes an unplanned task and clears its reminders with weekly writes disabled', async () => {
    const { harness, source, nativeTasks, setTime } = await setup(false);
    const log = TestBed.inject(OperationLogStoreService);
    const flush = TestBed.inject(OperationWriteFlushService);

    await harness.as(source, async () => {
      TestBed.inject(Store).dispatch(allDataWasLoaded());
      setTime(planAt);
      const taskId = nativeTasks.add('An unplanned task', false, {
        ...schedule,
        ...reminders,
      });
      await flush.flushPendingWrites();
      const beforeCloseSeq = await log.getLastSeq();
      expect(await readSingleTask(taskId)).toEqual(jasmine.objectContaining(reminders));

      setTime(endUtc);
      await runTaskIntent(nativeTasks.setDone.bind(nativeTasks, taskId));
      const closed = await readSingleTask(taskId);
      expect(closed.isDone).toBeTrue();
      expect(closed.doneOn).toBe(endUtc);
      expect(closed.remindAt).toBeUndefined();
      expect(closed.deadlineRemindAt).toBeUndefined();
      expect(closed.weeklyPlanning).toBeUndefined();
      expect(closed).toEqual(jasmine.objectContaining(schedule));
      const entries = await log.getOpsAfterSeq(beforeCloseSeq);
      const updates = entries.filter(
        ({ op }) => op.actionType === ActionType.TASK_SHARED_UPDATE,
      );
      expect(updates.length).toBe(1);
      expect(updates.at(0)?.op.entityId).toBe(taskId);
      expect(
        updates.map(({ op }) => extractActionPayload(op.payload)['weeklyOutcome']),
      ).toEqual([undefined]);
    });
  }, 15_000);
});
