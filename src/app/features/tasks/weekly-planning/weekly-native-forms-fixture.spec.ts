import {
  ApplicationRef,
  createComponent,
  createEnvironmentInjector,
  EnvironmentInjector,
  importProvidersFrom,
  inject,
  signal,
  type ComponentRef,
  type Type,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatNativeDateModule } from '@angular/material/core';
import {
  MAT_DIALOG_DEFAULT_OPTIONS,
  MatDialog,
  MatDialogConfig,
  MatDialogModule,
} from '@angular/material/dialog';
import { createApplication } from '@angular/platform-browser';
import { Router } from '@angular/router';
import { Store } from '@ngrx/store';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { EMPTY, firstValueFrom } from 'rxjs';
import enTranslations from '../../../../assets/i18n/en.json';
import { LayoutService } from '../../../core-ui/layout/layout.service';
import { ClipboardImageService } from '../../../core/clipboard-image/clipboard-image.service';
import { SnackService } from '../../../core/snack/snack.service';
import { GlobalTrackingIntervalService } from '../../../core/global-tracking-interval/global-tracking-interval.service';
import { SINGLETON_KEY, STORE_NAMES } from '../../../op-log/persistence/db-keys.const';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../../../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import { LocaleDatePipe } from '../../../ui/pipes/locale-date.pipe';
import { TimeBlockDeleteSidecarService } from '../../calendar-integration/time-block/time-block-delete-sidecar.service';
import { FocusModeService } from '../../focus-mode/focus-mode.service';
import { IssueService } from '../../issue/issue.service';
import { PlainspaceHandoffService } from '../../issue/providers/plainspace/plainspace-handoff.service';
import { DeletedTaskIssueSidecarService } from '../../issue/two-way-sync/deleted-task-issue-sidecar.service';
import { MenuTreeService } from '../../menu-tree/menu-tree.service';
import { INBOX_PROJECT } from '../../project/project.const';
import { ProjectService } from '../../project/project.service';
import { TagService } from '../../tag/tag.service';
import { WorkContextType } from '../../work-context/work-context.model';
import { WorkContextService } from '../../work-context/work-context.service';
import { selectTaskEntities } from '../store/task.selectors';
import { TaskAttachmentService } from '../task-attachment/task-attachment.service';
import { TaskDuplicateService } from '../task-duplicate.service';
import { TaskFocusService } from '../task-focus.service';
import { TaskMoveToProjectService } from '../task-move-to-project.service';
import { TaskMultiSelectService } from '../task-multi-select.service';
import { DEFAULT_TASK, type Task } from '../task.model';
import { TaskService } from '../task.service';
import { getWeekBounds } from './week-calendar';
import {
  getWeeklyToken,
  prepareWeeklyTransition,
  type WeeklyPlanning,
} from './weekly-task-state';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { WeeklyTaskService } from './weekly-task.service';

const calendar = { zone: 'Europe/Moscow', weekStart: 1 };
export const terminalAt = Date.parse('2027-01-03T20:59:00Z');
const assignment = {
  assignmentId: 'current-week',
  ...getWeekBounds(terminalAt, calendar),
};
export const cutoff = assignment.endUtc;
const t0 = {
  assignmentId: 'previous-week',
  ...getWeekBounds(assignment.startUtc - 1, calendar),
};
const plannedBy = { clientId: 'planner', opId: assignment.assignmentId };
export const reason = 'The prerequisite was removed';
export const planned: Task & { weeklyPlanning: WeeklyPlanning } = {
  ...DEFAULT_TASK,
  id: 'native-form-task',
  title: 'Review the weekly plan',
  projectId: INBOX_PROJECT.id,
  created: t0.startUtc,
  weeklyPlanning: {
    format: 1,
    revision: {
      rank: { m: 2, idM: plannedBy, a: 0, idA: null },
      origin: plannedBy,
      acceptedAtUtc: assignment.startUtc,
      cutoff: 'none',
    },
    assignment,
    lastReturn: {
      assignmentId: t0.assignmentId,
      endUtc: t0.endUtc,
      endDate: t0.endDate,
      zone: t0.zone,
    },
  },
};

export const intervalAt = (nowUtc: number): { lowerUtc: number; upperUtc: number } => ({
  lowerUtc: nowUtc,
  upperUtc: nowUtc,
});

export const terminalTask = (status: 'closed' | 'cancelled'): typeof planned => {
  const operation = { clientId: 'original-device', opId: status };
  const result = prepareWeeklyTransition(
    planned,
    status === 'closed' ? { kind: 'close' } : { kind: 'cancel', reason },
    {
      operation,
      requestId: status,
      kind: 'manual',
      time: { nowUtc: terminalAt, interval: intervalAt(terminalAt) },
      expectedToken: getWeeklyToken(planned, 'active'),
    },
  );
  if (!result.ok || !result.value.fields.weeklyPlanning)
    throw new Error('Expected a captured terminal task');
  const { isDone, doneOn, wontDoOn, weeklyPlanning } = result.value.fields;
  return {
    ...planned,
    isDone,
    doneOn: doneOn ?? undefined,
    wontDoOn: wontDoOn ?? undefined,
    weeklyPlanning,
  };
};

export const readTask = (): Task => {
  const task = TestBed.inject(Store).selectSignal(selectTaskEntities)()[planned.id];
  if (!task) throw new Error('Expected the original task in the Store');
  return task;
};

export const addTask = (harness: SyncFuzzHarness, task: Task): Promise<void> =>
  harness.dispatch(
    TaskSharedActions.addTask({
      task: structuredClone(task),
      workContextType: WorkContextType.PROJECT,
      workContextId: INBOX_PROJECT.id,
      isAddToBacklog: false,
      isAddToBottom: false,
    }),
  );

interface NativeFormsFixture {
  setup(enabled: boolean): Promise<EnvironmentInjector>;
  destroy(): void;
  createHost<T>(component: Type<T>, scope: EnvironmentInjector): ComponentRef<T>;
  setTime(time: number): void;
  readonly harness: SyncFuzzHarness;
  readonly source: FuzzDevice;
}

export const createNativeFormsFixture = (): NativeFormsFixture => {
  let harness: SyncFuzzHarness | undefined;
  let source: FuzzDevice;
  let serverClock: jasmine.Spy<ServerClock['nowInterval']>;
  let commands: EnvironmentInjector | undefined;
  let application: ApplicationRef | undefined;
  const hosts: ComponentRef<unknown>[] = [];

  const setTime = (time: number): void => {
    (Date.now as jasmine.Spy<typeof Date.now>).and.returnValue(time);
    serverClock.and.returnValue(intervalAt(time));
  };

  const setup = async (enabled: boolean): Promise<EnvironmentInjector> => {
    harness = await SyncFuzzHarness.create();
    source = await harness.addDevice('Native forms');
    await source.db.put(STORE_NAMES.CLIENT_ID, source.clientId, SINGLETON_KEY);
    await harness.restart(source);
    serverClock = spyOn(TestBed.inject(ServerClock), 'nowInterval');
    setTime(terminalAt);
    commands = createEnvironmentInjector(
      [
        TaskService,
        TaskFocusService,
        TaskMultiSelectService,
        DeletedTaskIssueSidecarService,
        TimeBlockDeleteSidecarService,
        WeeklyTaskService,
        { provide: Router, useValue: { url: '/' } },
        { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: enabled },
        { provide: GlobalTrackingIntervalService, useValue: { tick$: EMPTY } },
        {
          provide: WorkContextService,
          useValue: {
            activeWorkContextId: INBOX_PROJECT.id,
            activeWorkContextType: WorkContextType.PROJECT,
            activeWorkContext$: EMPTY,
            startableTasksForActiveContext: signal<Task[]>([]),
          },
        },
      ],
      TestBed.inject(EnvironmentInjector),
    );

    // A separate Angular root owns the dialogs and their UI services. The
    // harness still owns every command, Store transition and operation.
    application = await createApplication({
      providers: [
        importProvidersFrom(
          MatDialogModule,
          MatNativeDateModule,
          TranslateModule.forRoot(),
        ),
        {
          provide: MAT_DIALOG_DEFAULT_OPTIONS,
          useFactory: () =>
            Object.assign(new MatDialogConfig(), {
              injector: inject(EnvironmentInjector),
              enterAnimationDuration: 0,
              exitAnimationDuration: 0,
            }),
        },
        { provide: Store, useValue: TestBed.inject(Store) },
        { provide: SnackService, useValue: TestBed.inject(SnackService) },
        { provide: TaskService, useValue: commands.get(TaskService) },
        { provide: WeeklyTaskService, useValue: commands.get(WeeklyTaskService) },
        { provide: TaskFocusService, useValue: commands.get(TaskFocusService) },
        { provide: WorkContextService, useValue: commands.get(WorkContextService) },
        { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: enabled },
        LocaleDatePipe,
        { provide: ProjectService, useValue: {} },
        { provide: TagService, useValue: {} },
        { provide: MenuTreeService, useValue: {} },
        { provide: IssueService, useValue: {} },
        { provide: PlainspaceHandoffService, useValue: {} },
        { provide: FocusModeService, useValue: {} },
        { provide: TaskMoveToProjectService, useValue: {} },
        { provide: TaskDuplicateService, useValue: {} },
        { provide: TaskAttachmentService, useValue: {} },
        { provide: ClipboardImageService, useValue: {} },
        { provide: LayoutService, useValue: { isXs: signal(false) } },
      ],
    });
    const translate = application.injector.get(TranslateService);
    translate.setTranslation('en', enTranslations);
    await firstValueFrom(translate.use('en'));
    return application.injector;
  };

  const destroy = (): void => {
    application?.injector.get(MatDialog).closeAll();
    for (const host of hosts.splice(0)) host.destroy();
    application?.destroy();
    commands?.destroy();
    application = undefined;
    commands = undefined;
    for (const device of harness?.devices ?? []) device.db.close();
    harness = undefined;
    SyncFuzzHarness.dispose();
  };

  // Attach only the opened form. The source classes own their real handlers,
  // while unrelated menu and detail content need not render.
  const createHost = <T>(
    component: Type<T>,
    scope: EnvironmentInjector,
  ): ComponentRef<T> => {
    const host = createComponent(component, { environmentInjector: scope });
    hosts.push(host);
    host.setInput('task', { ...readTask(), subTasks: [] });
    return host;
  };

  return {
    setup,
    destroy,
    createHost,
    setTime,
    get harness() {
      if (!harness) throw new Error('Expected the forms harness to be running');
      return harness;
    },
    get source() {
      return source;
    },
  };
};
