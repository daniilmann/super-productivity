import {
  createEnvironmentInjector,
  DestroyRef,
  EnvironmentInjector,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import { Store } from '@ngrx/store';
import { EMPTY, firstValueFrom } from 'rxjs';
import { GlobalTrackingIntervalService } from '../../../core/global-tracking-interval/global-tracking-interval.service';
import { CapacitorPlatformService } from '../../../core/platform/capacitor-platform.service';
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
const priorPlanAt = Date.parse('2026-12-23T12:00:00Z');
const schedule = {
  dueWithTime: Date.parse('2027-01-06T12:00:00Z'),
  deadlineWithTime: Date.parse('2027-01-07T12:00:00Z'),
};
const reminders = {
  remindAt: schedule.dueWithTime - 3_600_000,
  deadlineRemindAt: schedule.deadlineWithTime - 3_600_000,
};
const timedFields = { ...schedule, ...reminders };

const readTask = async (id: string, childId?: string): Promise<Task> => {
  const tasks = await firstValueFrom(TestBed.inject(Store).select(selectAllTasks));
  expect(tasks.map((task) => task.id)).toEqual(childId ? [id, childId] : [id]);
  const task = tasks.find((candidate) => candidate.id === id);
  if (!task) throw new Error('Expected the original task in the active store');
  return task;
};

const runTaskIntent = async <T>(intent: () => T): Promise<Awaited<T>> => {
  const result = await intent();
  await TestBed.inject(OperationWriteFlushService).flushPendingWrites();
  return result;
};

const controlTime = (): {
  clock: ServerClock;
  setWallTime: (wallUtc: number) => void;
  sample: (serverUtc: number, wallUtc?: number) => void;
} => {
  const clock = TestBed.inject(ServerClock);
  const monotonic = spyOn(performance, 'now');
  const wallClock = Date.now as jasmine.Spy<typeof Date.now>;
  const setWallTime = (wallUtc: number): void => {
    wallClock.and.returnValue(wallUtc);
    monotonic.and.returnValue(wallUtc - priorPlanAt);
  };
  const sample = (serverUtc: number, wallUtc = serverUtc): void => {
    setWallTime(wallUtc);
    clock.observe(serverUtc, clock.startMeasurement());
  };
  return { clock, setWallTime, sample };
};

const planWeek = async (
  weeklyTasks: WeeklyTaskService,
  taskId: string,
  requestId: string,
): Promise<string> => {
  const { rows, week } = await weeklyTasks.readOverview();
  const row = rows.find((candidate) => candidate.taskId === taskId);
  if (!row) throw new Error('Expected the task in the weekly overview');
  const { opId } = await weeklyTasks.executeActiveLifecycle({
    kind: 'plan',
    taskId,
    requestId,
    week,
    expectedToken: row.lifecycleToken,
  });
  return opId;
};

const packaged = { legacy: false, safBridge: true };

describe('native weekly task close and reopen', () => {
  let device: FuzzDevice | undefined;
  let injector: EnvironmentInjector | undefined;
  let restoreWebLocks: (() => void) | undefined;

  const disableWebLocks = (): void => {
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    restoreWebLocks = () => {
      if (descriptor) Object.defineProperty(navigator, 'locks', descriptor);
      else delete (navigator as { locks?: LockManager }).locks;
    };
  };

  afterEach(() => {
    restoreWebLocks?.();
    restoreWebLocks = undefined;
    injector?.destroy();
    injector = undefined;
    device?.db.close();
    device = undefined;
    SyncFuzzHarness.dispose();
  });

  const setup = async (
    writeEnabled: boolean,
    android?: typeof packaged,
  ): Promise<[SyncFuzzHarness, FuzzDevice, TaskService, WeeklyTaskService]> => {
    const harness = await SyncFuzzHarness.create();
    const source = await harness.addDevice('Native');
    device = source;
    await source.db.put(STORE_NAMES.CLIENT_ID, source.clientId, SINGLETON_KEY);
    await harness.restart(source);

    const androidPlatform = {
      platform: 'android',
      isNative: true,
      isLegacyAndroidWebView: android?.legacy ?? false,
    } satisfies Partial<CapacitorPlatformService>;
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
        ...(android
          ? [{ provide: CapacitorPlatformService, useValue: androidPlatform }]
          : []),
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

    if (android) {
      spyOn(Capacitor, 'isPluginAvailable')
        .and.callThrough()
        .withArgs('SafBridge')
        .and.returnValue(android.safBridge);
    }
    return [harness, source, injector.get(TaskService), injector.get(WeeklyTaskService)];
  };

  for (const { label, android } of [
    { label: 'at cutoff in the browser', android: undefined },
    { label: 'before cutoff on packaged Android without Web Locks', android: packaged },
  ]) {
    it(`records a native close ${label} and reopens the same task with the saved return`, async () => {
      const [harness, source, nativeTasks, weeklyTasks] = await setup(true, android);
      const log = TestBed.inject(OperationLogStoreService);
      const { sample } = controlTime();

      await harness.as(source, async () => {
        TestBed.inject(Store).dispatch(allDataWasLoaded());
        sample(android ? priorPlanAt : planAt);
        const taskId = nativeTasks.add('Review the weekly plan', false, timedFields);
        const priorPlan = android
          ? await planWeek(weeklyTasks, taskId, 'previous-plan')
          : undefined;
        if (android) sample(planAt);
        const assignmentId = await planWeek(weeklyTasks, taskId, 'current-plan');
        const planned = await readTask(taskId);
        const returnFact = {
          assignmentId: priorPlan ?? assignmentId,
          endUtc: priorPlan ? Date.parse('2026-12-27T21:00:00Z') : endUtc,
          endDate: priorPlan ? '2026-12-28' : '2027-01-04',
          zone: 'Europe/Moscow',
        };
        expect(planned.weeklyPlanning).toEqual(
          jasmine.objectContaining({
            assignment: jasmine.objectContaining({ assignmentId, endUtc }),
            ...(android && { lastReturn: returnFact }),
          }),
        );
        expect(planned).toEqual(jasmine.objectContaining(reminders));
        const planEntry = await log.getOpById(assignmentId);
        if (!planEntry) throw new Error('Expected the plan in the operation log');
        if (android) disableWebLocks();
        const closeAt = android ? endUtc - 60_000 : endUtc;
        const closeCutoff = android ? 'before' : 'atOrAfter';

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
                cutoff: isDone ? closeCutoff : 'none',
                extinguishedAssignmentId: isDone ? assignmentId : null,
                fields: jasmine.objectContaining({
                  isDone,
                  doneOn: isDone ? acceptedAtUtc : null,
                  weeklyPlanning: jasmine.objectContaining({ lastReturn: returnFact }),
                }),
              }),
            );
        };

        // On either side of the cutoff the server interval governs, despite the wall clock.
        sample(closeAt + 1, android ? endUtc + 60_000 : endUtc - 60_000);
        const close = nativeTasks.setDone.bind(nativeTasks, taskId);
        // The UI receives false. On failure, surface the original admission error.
        const lifecycle = spyOn(weeklyTasks, 'executeNativeLifecycle').and.callThrough();
        if ((await runTaskIntent(close)) !== true) {
          if (lifecycle.calls.any()) await lifecycle.calls.mostRecent().returnValue;
          throw new Error('Expected the native weekly close to succeed');
        }
        const closed = await readTask(taskId);
        expect(closed.isDone).toBeTrue();
        expect(closed.doneOn).toBe(closeAt);
        expect(closed.remindAt).toBeUndefined();
        expect(closed.deadlineRemindAt).toBeUndefined();
        expect(closed).toEqual(jasmine.objectContaining(schedule));
        await expectTransition(planEntry.seq, 'close', closeAt);
        const closedPlanning = closed.weeklyPlanning;
        expect(closedPlanning).toEqual(
          jasmine.objectContaining({ lastReturn: returnFact }),
        );
        if (isKnownWeeklyPlanning(closedPlanning))
          expect(closedPlanning.assignment).toBeUndefined();

        const afterCloseSeq = await log.getLastSeq();
        sample(endUtc + 120_000);
        await runTaskIntent(close);
        expect(await log.getOpsAfterSeq(afterCloseSeq))
          .withContext('repeated close')
          .toEqual([]);
        const stillClosed = await readTask(taskId);
        expect(stillClosed.doneOn).toBe(closed.doneOn);
        expect(stillClosed.weeklyPlanning).toEqual(closed.weeklyPlanning);

        const beforeReopenSeq = await log.getLastSeq();
        sample(reopenAt + 1);
        expect(
          await runTaskIntent(nativeTasks.setUnDone.bind(nativeTasks, taskId)),
        ).toBeTrue();
        await expectTransition(beforeReopenSeq, 'reopen', reopenAt);

        const reopened = await readTask(taskId);
        expect(reopened.isDone).toBeFalse();
        expect(reopened.doneOn).toBeUndefined();
        expect(reopened.wontDoOn).toBeUndefined();
        expect(reopened.remindAt).toBeUndefined();
        expect(reopened.deadlineRemindAt).toBeUndefined();
        const planning = isKnownWeeklyPlanning(reopened.weeklyPlanning)
          ? reopened.weeklyPlanning
          : undefined;
        expect(planning?.lastReturn).toEqual(returnFact);
        expect(planning?.assignment).toBeUndefined();
        const reopenedOverview = await weeklyTasks.readOverview();
        expect(
          reopenedOverview.rows.find((candidate) => candidate.taskId === taskId)?.state,
        ).toBe('backlog');
      });
    }, 15_000);
  }

  it('still closes an unplanned task and clears its reminders with weekly writes disabled', async () => {
    const [harness, source, nativeTasks] = await setup(false);
    const { setWallTime } = controlTime();
    const log = TestBed.inject(OperationLogStoreService);
    await harness.as(source, async () => {
      TestBed.inject(Store).dispatch(allDataWasLoaded());
      setWallTime(planAt);
      const taskId = await runTaskIntent(() =>
        nativeTasks.add('An unplanned task', false, timedFields),
      );
      const beforeCloseSeq = await log.getLastSeq();
      expect(await readTask(taskId)).toEqual(jasmine.objectContaining(reminders));

      setWallTime(endUtc);
      await runTaskIntent(nativeTasks.setDone.bind(nativeTasks, taskId));
      const closed = await readTask(taskId);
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

  for (const [label, android] of [
    ['legacy WebView', { legacy: true, safBridge: true }],
    ['missing SafBridge', { legacy: false, safBridge: false }],
    ['an expired server sample', packaged],
    ['a server interval crossing cutoff', packaged],
    ['automatic close of an assigned parent', packaged],
  ] as const) {
    it(`rejects a native Android close without changing the task or log for ${label}`, async () => {
      const [harness, source, nativeTasks, weeklyTasks] = await setup(true, android);
      const log = TestBed.inject(OperationLogStoreService);
      const { clock, sample, setWallTime } = controlTime();
      await harness.as(source, async () => {
        TestBed.inject(Store).dispatch(allDataWasLoaded());
        sample(planAt);
        const taskId = nativeTasks.add('Review the weekly plan', false);
        const childId =
          label === 'automatic close of an assigned parent'
            ? nativeTasks.addSubTaskTo(taskId, { title: 'Last item' })
            : undefined;
        const assignmentId = await planWeek(weeklyTasks, taskId, 'current-plan');
        if (childId) await runTaskIntent(() => nativeTasks.setDone(childId));
        const planned = await readTask(taskId, childId);
        disableWebLocks();
        if (label === 'an expired server sample') {
          setWallTime(planAt + 300_001);
          expect(clock.nowInterval()).toBeUndefined();
        } else if (label === 'a server interval crossing cutoff') {
          sample(endUtc);
          expect(clock.nowInterval()).toEqual({
            lowerUtc: endUtc - 1,
            upperUtc: endUtc + 1,
          });
        }

        const before = await log.getLastSeq();
        if (childId) {
          const child = await firstValueFrom(nativeTasks.getByIdOnce$(childId));
          const autoChildren = [child];
          expect(child.isDone).toBeTrue();
          const planning = planned.weeklyPlanning;
          expect(
            isKnownWeeklyPlanning(planning) && planning.assignment?.assignmentId,
          ).toBe(assignmentId);
          await runTaskIntent(() =>
            expectAsync(
              weeklyTasks.executeNativeLifecycle(planned, true, { autoChildren }),
            ).toBeRejectedWithError('Weekly task write has no shared barrier'),
          );
        } else {
          expect(await runTaskIntent(() => nativeTasks.setDone(taskId))).toBeFalse();
        }
        expect(await readTask(taskId, childId)).toEqual(planned);
        expect(await log.getOpsAfterSeq(before)).toEqual([]);
      });
    }, 15_000);
  }
});
