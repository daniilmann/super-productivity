import {
  createComponent,
  createEnvironmentInjector,
  EnvironmentInjector,
  signal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialogRef, MatDialogState } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Router } from '@angular/router';
import { Store } from '@ngrx/store';
import { TranslateStore } from '@ngx-translate/core';
import { EMPTY, firstValueFrom, of, Subject } from 'rxjs';
import { GlobalTrackingIntervalService } from '../../../core/global-tracking-interval/global-tracking-interval.service';
import type { SnackParams } from '../../../core/snack/snack.model';
import { SnackService } from '../../../core/snack/snack.service';
import { extractActionPayload } from '../../../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../../../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../../../op-log/persistence/operation-log-store.service';
import { OperationWriteFlushService } from '../../../op-log/sync/operation-write-flush.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../../../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { allDataWasLoaded } from '../../../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import { LocaleDatePipe } from '../../../ui/pipes/locale-date.pipe';
import { TimeBlockDeleteSidecarService } from '../../calendar-integration/time-block/time-block-delete-sidecar.service';
import { IssueSyncStateService } from '../../issue/two-way-sync/issue-sync-state.service';
import { DeletedTaskIssueSidecarService } from '../../issue/two-way-sync/deleted-task-issue-sidecar.service';
import { MenuTreeService } from '../../menu-tree/menu-tree.service';
import { INBOX_PROJECT } from '../../project/project.const';
import { ProjectService } from '../../project/project.service';
import { ReminderService } from '../../reminder/reminder.service';
import { TimeTrackingService } from '../../time-tracking/time-tracking.service';
import { WorkContextType } from '../../work-context/work-context.model';
import { WorkContextService } from '../../work-context/work-context.service';
import { DialogViewTaskRemindersComponent } from '../dialog-view-task-reminders/dialog-view-task-reminders.component';
import { selectTaskEntities } from '../store/task.selectors';
import { TaskBulkActionService } from '../task-bulk-action.service';
import { TaskFocusService } from '../task-focus.service';
import { TaskMoveToProjectService } from '../task-move-to-project.service';
import { TaskMultiSelectService } from '../task-multi-select.service';
import { TaskTimeSyncService } from '../task-time-sync.service';
import type { Task, TaskWithReminderData } from '../task.model';
import { TaskService } from '../task.service';
import { getWontDoChanges } from '../util/is-wont-do-task';
import { isKnownWeeklyPlanning } from './weekly-task-state';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { WeeklyTaskService } from './weekly-task.service';

const now = Date.parse('2026-12-30T12:00:00Z');
const reminderAt = now - 60_000;
const reminderFields = { deadlineDay: '2026-12-30', deadlineRemindAt: reminderAt };
type SnackRenderer = (
  component: unknown,
  config: { data: SnackParams },
) => { afterDismissed: () => typeof EMPTY };

const turn = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('native weekly task sources', () => {
  let harness: SyncFuzzHarness;
  let source: FuzzDevice;
  let injector: EnvironmentInjector;
  let log: OperationLogStoreService;
  let tasks: TaskService;
  let clock: jasmine.Spy<ServerClock['nowInterval']>;
  let rendered: jasmine.Spy<SnackRenderer>;

  beforeEach(async () => {
    harness = await SyncFuzzHarness.create();
    source = await harness.addDevice('Native sources');
    await source.db.put(STORE_NAMES.CLIENT_ID, source.clientId, SINGLETON_KEY);
    await harness.restart(source);
    log = TestBed.inject(OperationLogStoreService);
    clock = spyOn(TestBed.inject(ServerClock), 'nowInterval').and.returnValue({
      lowerUtc: now,
      upperUtc: now,
    });
    (Date.now as jasmine.Spy).and.returnValue(now);
    rendered = jasmine.createSpy<SnackRenderer>('render snack').and.returnValue({
      afterDismissed: () => EMPTY,
    });
    injector = createEnvironmentInjector(
      [
        TaskService,
        TaskBulkActionService,
        TaskFocusService,
        TaskMultiSelectService,
        DeletedTaskIssueSidecarService,
        TimeBlockDeleteSidecarService,
        WeeklyTaskService,
        LocaleDatePipe,
        ProjectService,
        SnackService,
        { provide: MatSnackBar, useValue: { openFromComponent: rendered } },
        { provide: TranslateStore, useValue: { getTranslations: () => ({}) } },
        { provide: TaskMoveToProjectService, useValue: {} },
        TaskTimeSyncService,
        IssueSyncStateService,
        { provide: TimeTrackingService, useValue: {} },
        { provide: MenuTreeService, useValue: { buildProjectListInTreeOrder: () => [] } },
        { provide: Router, useValue: { url: '/' } },
        { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: true },
        { provide: GlobalTrackingIntervalService, useValue: { tick$: EMPTY } },
        {
          provide: WorkContextService,
          useValue: {
            activeWorkContextId: INBOX_PROJECT.id,
            activeWorkContextType: WorkContextType.PROJECT,
            activeWorkContextTypeAndId$: of({
              activeId: INBOX_PROJECT.id,
              activeType: WorkContextType.PROJECT,
            }),
            flatDoneTodayNr$: of(0),
            startableTasksForActiveContext: signal<Task[]>([]),
          },
        },
      ],
      TestBed.inject(EnvironmentInjector),
    );
    tasks = injector.get(TaskService);
  });

  afterEach(() => {
    injector.destroy();
    source.db.close();
    SyncFuzzHarness.dispose();
  });

  const task = (id: string): Task =>
    TestBed.inject(Store).selectSignal(selectTaskEntities)()[id] as Task;

  const plan = async (id: string): Promise<void> => {
    const weekly = injector.get(WeeklyTaskService);
    const overview = await weekly.readOverview();
    const row = overview.rows.find((candidate) => candidate.taskId === id);
    if (!row) throw new Error('Expected the task in the weekly overview');
    await weekly.executeActiveLifecycle({
      kind: 'plan',
      taskId: id,
      week: overview.week,
      requestId: 'native-source-test',
      expectedToken: row.lifecycleToken,
    });
  };

  const holdClose = (id: string): { entered: Promise<void>; release: () => void } => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const append = log.appendWithVectorClockOverwrite.bind(log);
    spyOn(log, 'appendWithVectorClockOverwrite').and.callFake(async (op, ...rest) => {
      if (op.entityId === id && extractActionPayload(op.payload)['weeklyOutcome']) {
        enter();
        await gate;
      }
      return append(op, ...rest);
    });
    return { entered, release };
  };

  const bulkSelection = (ids: string[]): TaskBulkActionService => {
    const selection = injector.get(TaskMultiSelectService);
    ids.forEach((id) => {
      selection.toggle(id);
    });
    return injector.get(TaskBulkActionService);
  };

  for (const change of ['reassigned', 'deleted', 'cancelled'] as const) {
    it(`keeps the original bulk selection when the second task is ${change}`, async () => {
      await harness.as(source, async () => {
        TestBed.inject(Store).dispatch(allDataWasLoaded());
        const a = tasks.add('First', false);
        const b = tasks.add('Second', false);
        await plan(a);
        await plan(b);
        const bulk = bulkSelection([a, b]);
        const before = await log.getLastSeq();
        const gate = holdClose(a);
        const result = bulk.markDone();
        await gate.entered;
        expect(task(a).isDone).toBeTrue();
        try {
          if (change === 'deleted') {
            tasks.remove({ ...task(b), subTasks: [] });
          } else if (change === 'cancelled') {
            void tasks.update(b, getWontDoChanges(now));
          } else {
            // Apply the other branch to the real live Store while A still holds the log lock.
            const planning = task(b).weeklyPlanning;
            if (!isKnownWeeklyPlanning(planning) || !planning.assignment) {
              throw new Error('Expected the original assignment');
            }
            void tasks.update(b, {
              weeklyPlanning: {
                ...planning,
                assignment: { ...planning.assignment, assignmentId: crypto.randomUUID() },
              },
            });
          }
        } finally {
          gate.release();
          await result;
        }
        await TestBed.inject(OperationWriteFlushService).flushPendingWrites();
        const ops = await log.getOpsAfterSeq(before);
        expect(ops.filter(({ op }) => op.entityId === b).length).toBe(1);
        if (change === 'deleted') expect(task(b)).toBeUndefined();
        else expect(task(b).isDone).toBe(change === 'cancelled');
        await turn(125);
        expect(rendered.calls.allArgs().map(([, cfg]) => cfg.data)).toEqual([
          jasmine.objectContaining({
            type: 'ERROR',
            translateParams: { count: 1 },
          }),
        ]);
      });
    }, 15_000);
  }

  it('rejects a pending single close if the task was cancelled with the same done flag', async () => {
    await harness.as(source, async () => {
      TestBed.inject(Store).dispatch(allDataWasLoaded());
      const a = tasks.add('First', false);
      const b = tasks.add('Second', false);
      await plan(a);
      await plan(b);
      const gate = holdClose(a);
      const first = tasks.setDone(a);
      await gate.entered;
      const second = tasks.setDone(b);
      void tasks.update(b, getWontDoChanges(now));
      gate.release();
      expect(await first).toBeTrue();
      expect(await second).toBeFalse();
      expect(task(b).wontDoOn).toBe(now);
    });
  }, 15_000);

  const asReminder = (id: string): TaskWithReminderData => ({
    ...task(id),
    isDeadlineReminder: true,
    reminderData: { remindAt: reminderAt },
  });

  const showReminders = (
    ids: string[],
  ): {
    dialog: DialogViewTaskRemindersComponent;
    active: Subject<TaskWithReminderData[]>;
    close: jasmine.Spy;
    host: HTMLElement;
    destroy: () => void;
  } => {
    const active = new Subject<TaskWithReminderData[]>();
    const close = jasmine.createSpy('close reminders');
    let state: MatDialogState = MatDialogState.OPEN;
    close.and.callFake(() => (state = MatDialogState.CLOSING));
    const component = createEnvironmentInjector(
      [
        { provide: MAT_DIALOG_DATA, useValue: { reminders: ids.map(asReminder) } },
        { provide: ReminderService, useValue: { onRemindersActive$: active } },
        { provide: MatDialogRef, useValue: { close, getState: () => state } },
      ],
      injector,
    );
    const host = document.createElement('div');
    document.body.appendChild(host);
    const fixture = createComponent(DialogViewTaskRemindersComponent, {
      hostElement: host,
      environmentInjector: component,
    });
    return {
      dialog: fixture.instance,
      active,
      close,
      host,
      destroy: () => {
        fixture.destroy();
        component.destroy();
        host.remove();
      },
    };
  };

  it('keeps the only reminder until the optimistic Store completion is durable', async () => {
    await harness.as(source, async () => {
      TestBed.inject(Store).dispatch(allDataWasLoaded());
      const a = tasks.add('First reminder', false, reminderFields);
      await plan(a);
      const { dialog, close, destroy } = showReminders([a]);
      const gate = holdClose(a);
      try {
        dialog.markTaskAsDone(asReminder(a));
        await gate.entered;
        expect(task(a).isDone).toBeTrue();
        expect(close).not.toHaveBeenCalled();
      } finally {
        gate.release();
        await TestBed.inject(OperationWriteFlushService).flushPendingWrites();
        await turn();
        expect(close).toHaveBeenCalledTimes(1);
        destroy();
      }
    });
  }, 15_000);

  const reminderButton = (host: HTMLElement, id: string): HTMLButtonElement => {
    const row = document.createElement('div');
    row.className = 'task';
    row.dataset['id'] = id;
    const button = document.createElement('button');
    button.setAttribute('aria-haspopup', 'menu');
    button.textContent = 'Snooze';
    row.appendChild(button);
    host.appendChild(row);
    return button;
  };

  it('retries an ordinary refusal and keeps a reminder that arrived during bulk completion', async () => {
    await harness.as(source, async () => {
      const store = TestBed.inject(Store);
      store.dispatch(allDataWasLoaded());
      const a = tasks.add('First reminder', false, reminderFields);
      const b = tasks.add('New reminder', false, reminderFields);
      const c = tasks.add('Other selected reminder', false, reminderFields);
      await plan(a);
      const { dialog, active, close, host, destroy } = showReminders([a, c]);
      const firstButton = reminderButton(host, a);
      const dispatch = spyOn(store, 'dispatch').and.callThrough();
      const opened = spyOn(injector.get(SnackService), 'open').and.callThrough();
      const setDone = spyOn(tasks, 'setDone').and.callThrough();
      try {
        clock.and.returnValue(undefined);
        dialog.markTaskAsDone(asReminder(a));
        expect(await setDone.calls.mostRecent().returnValue).toBeFalse();
        expect(dialog.taskIds$.value).toEqual([a, c]);
        expect(close).not.toHaveBeenCalled();
        expect(task(a).isDone).toBeFalse();

        clock.and.returnValue({ lowerUtc: now, upperUtc: now });
        const gate = holdClose(a);
        firstButton.focus();
        const retry = dialog.markAllTasksAsDone();
        await gate.entered;
        const nextButton = reminderButton(host, b);
        try {
          active.next([asReminder(c), asReminder(b)]);
          expect(dialog.taskIds$.value).toEqual([a, c, b]);
          expect(close).not.toHaveBeenCalled();
        } finally {
          gate.release();
        }
        await retry;
        firstButton.parentElement?.remove();
        await turn();
        expect(document.activeElement).toBe(nextButton);
        expect(dialog.taskIds$.value).toEqual([b]);
        expect(task(c).isDone).toBeTrue();
        expect(dialog.isDisableControls).toBeFalse();
        expect(close).not.toHaveBeenCalled();
        setDone.calls.reset();
        dialog.markTaskAsDone(asReminder(a));
        expect(setDone).not.toHaveBeenCalled();
        expect(opened.calls.count()).toBe(1);
        expect(dispatch).not.toHaveBeenCalledWith(
          TaskSharedActions.clearDeadlineReminder({ taskId: b }),
        );
        expect(task(b).deadlineRemindAt).toBe(reminderAt);
      } finally {
        destroy();
      }
    });
  }, 15_000);

  it('leaves a refused project tree discoverable and then carries it to the Inbox in order', async () => {
    await harness.as(source, async () => {
      TestBed.inject(Store).dispatch(allDataWasLoaded());
      const projects = injector.get(ProjectService);
      const projectId = projects.add({ title: 'Source project' });
      const parent = tasks.add('Parent', false, { projectId });
      const child = tasks.addSubTaskTo(parent, { title: 'First child' });
      const sibling = tasks.addSubTaskTo(parent, { title: 'Second child' });
      await plan(parent);
      await tasks.setDone(parent);
      const before = await projects.getCompletionInfo(projectId);
      expect(before.topLevelTasksWithUnfinishedWork.map(({ id }) => id)).toEqual([
        parent,
      ]);
      clock.and.returnValue(undefined);
      expect(
        await projects.moveTasksToInbox(before.topLevelTasksWithUnfinishedWork),
      ).toBeFalse();
      expect(task(parent).projectId).toBe(projectId);
      expect(task(child).projectId).toBe(projectId);
      expect(task(parent).isDone).toBeTrue();

      const retry = await projects.getCompletionInfo(projectId);
      expect(retry.topLevelTasksWithUnfinishedWork.map(({ id }) => id)).toEqual([parent]);
      clock.and.returnValue({ lowerUtc: now, upperUtc: now });
      await projects.moveTasksToInbox(retry.topLevelTasksWithUnfinishedWork);
      projects.complete(projectId, now);
      expect(task(parent).isDone).toBeFalse();
      expect(task(child).isDone).toBeFalse();
      expect(task(parent).subTaskIds).toEqual([child, sibling]);
      for (const id of [parent, child, sibling])
        expect(task(id).projectId).toBe(INBOX_PROJECT.id);
      expect(
        (await firstValueFrom(projects.getByIdOnce$(projectId)))?.isArchived,
      ).toBeTrue();
    });
  }, 15_000);
});
