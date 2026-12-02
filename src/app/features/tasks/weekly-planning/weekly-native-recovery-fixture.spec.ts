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
import { EMPTY, of, Subject } from 'rxjs';
import { GlobalTrackingIntervalService } from '../../../core/global-tracking-interval/global-tracking-interval.service';
import type { SnackParams } from '../../../core/snack/snack.model';
import { SnackService } from '../../../core/snack/snack.service';
import { SINGLETON_KEY, STORE_NAMES } from '../../../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../../../op-log/persistence/operation-log-store.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../../../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { LocaleDatePipe } from '../../../ui/pipes/locale-date.pipe';
import { TimeBlockDeleteSidecarService } from '../../calendar-integration/time-block/time-block-delete-sidecar.service';
import { IssueSyncStateService } from '../../issue/two-way-sync/issue-sync-state.service';
import { DeletedTaskIssueSidecarService } from '../../issue/two-way-sync/deleted-task-issue-sidecar.service';
import { MenuTreeService } from '../../menu-tree/menu-tree.service';
import { INBOX_PROJECT } from '../../project/project.const';
import { ProjectService } from '../../project/project.service';
import { ReminderService } from '../../reminder/reminder.service';
import { DialogViewTaskRemindersComponent } from '../dialog-view-task-reminders/dialog-view-task-reminders.component';
import { TimeTrackingService } from '../../time-tracking/time-tracking.service';
import { WorkContextType } from '../../work-context/work-context.model';
import { WorkContextService } from '../../work-context/work-context.service';
import { TaskInternalEffects } from '../store/task-internal.effects';
import { TaskBulkActionService } from '../task-bulk-action.service';
import { TaskFocusService } from '../task-focus.service';
import { TaskMoveToProjectService } from '../task-move-to-project.service';
import { TaskMultiSelectService } from '../task-multi-select.service';
import { TaskTimeSyncService } from '../task-time-sync.service';
import type { Task, TaskWithReminderData } from '../task.model';
import { TaskService } from '../task.service';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { WeeklyTaskService } from './weekly-task.service';

export const recoveryTestTime = Date.parse('2026-12-30T12:00:00Z');
type SnackRenderer = (
  component: unknown,
  config: { data: SnackParams },
) => { afterDismissed: () => typeof EMPTY; onAction: () => typeof EMPTY };

interface RecoveryFixture {
  harness: SyncFuzzHarness;
  source: FuzzDevice;
  log: OperationLogStoreService;
  store: Store;
  rendered: jasmine.Spy<SnackRenderer>;
  injector: EnvironmentInjector;
  tasks: TaskService;
  destroy: () => void;
}

export const setupNativeRecovery = async (): Promise<RecoveryFixture> => {
  const harness = await SyncFuzzHarness.create();
  const source = await harness.addDevice('Native recovery');
  await source.db.put(STORE_NAMES.CLIENT_ID, source.clientId, SINGLETON_KEY);
  await harness.restart(source);
  const log = TestBed.inject(OperationLogStoreService);
  const store = TestBed.inject<Store>(Store);
  spyOn(TestBed.inject(ServerClock), 'nowInterval').and.returnValue({
    lowerUtc: recoveryTestTime,
    upperUtc: recoveryTestTime,
  });
  (Date.now as jasmine.Spy).and.returnValue(recoveryTestTime);
  const rendered = jasmine.createSpy<SnackRenderer>('render snack').and.returnValue({
    afterDismissed: () => EMPTY,
    onAction: () => EMPTY,
  });
  const injector = createEnvironmentInjector(
    [
      TaskService,
      TaskBulkActionService,
      TaskFocusService,
      TaskInternalEffects,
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
  const tasks = injector.get(TaskService);
  spyOn(TestBed.inject(SnackService), 'open').and.callFake(
    injector.get(SnackService).open.bind(injector.get(SnackService)),
  );
  return {
    harness,
    source,
    log,
    store,
    rendered,
    injector,
    tasks,
    destroy: () => {
      injector.destroy();
      source.db.close();
      SyncFuzzHarness.dispose();
    },
  };
};

export const openReminderTestDialog = (
  injector: EnvironmentInjector,
  reminders: TaskWithReminderData[],
): {
  active: Subject<TaskWithReminderData[]>;
  close: jasmine.Spy;
  dialog: DialogViewTaskRemindersComponent;
  destroy: () => void;
} => {
  const active = new Subject<TaskWithReminderData[]>();
  const close = jasmine.createSpy('close reminders');
  let state: MatDialogState = MatDialogState.OPEN;
  close.and.callFake(() => (state = MatDialogState.CLOSING));
  const environment = createEnvironmentInjector(
    [
      { provide: MAT_DIALOG_DATA, useValue: { reminders } },
      { provide: ReminderService, useValue: { onRemindersActive$: active } },
      { provide: MatDialogRef, useValue: { close, getState: () => state } },
    ],
    injector,
  );
  const host = document.createElement('div');
  document.body.appendChild(host);
  const component = createComponent(DialogViewTaskRemindersComponent, {
    hostElement: host,
    environmentInjector: environment,
  });
  return {
    active,
    close,
    dialog: component.instance,
    destroy: () => {
      component.destroy();
      environment.destroy();
      host.remove();
    },
  };
};
