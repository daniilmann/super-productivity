import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { provideRouter } from '@angular/router';
import { Store, StoreModule } from '@ngrx/store';
import { TranslateService } from '@ngx-translate/core';
import { EMPTY, firstValueFrom } from 'rxjs';
import { DateService } from '../../core/date/date.service';
import { GlobalTrackingIntervalService } from '../../core/global-tracking-interval/global-tracking-interval.service';
import { SnackService } from '../../core/snack/snack.service';
import { ImexViewService } from '../../imex/imex-meta/imex-view.service';
import { appStateReducer } from '../../root-store/app-state/app-state.reducer';
import { taskSharedCrudMetaReducer } from '../../root-store/meta/task-shared-meta-reducers/task-shared-crud.reducer';
import { LOCAL_ACTIONS } from '../../util/local-actions.token';
import { ArchiveService } from '../archive/archive.service';
import { TaskArchiveService } from '../archive/task-archive.service';
import { GlobalConfigService } from '../config/global-config.service';
import { menuTreeReducer } from '../menu-tree/store/menu-tree.reducer';
import { noteReducer } from '../note/store/note.reducer';
import { sectionReducer } from '../section/store/section.reducer';
import { tagReducer } from '../tag/store/tag.reducer';
import { initialTaskState, taskReducer } from '../tasks/store/task.reducer';
import { selectTaskEntities } from '../tasks/store/task.selectors';
import { TaskFocusService } from '../tasks/task-focus.service';
import { DEFAULT_TASK, type Task } from '../tasks/task.model';
import { getProductWeek } from '../tasks/weekly-planning/week-calendar';
import {
  getLastReturn,
  getWeeklyState,
} from '../tasks/weekly-planning/weekly-task-state';
import { TimeTrackingService } from '../time-tracking/time-tracking.service';
import { WorkContextService } from '../work-context/work-context.service';
import { DEFAULT_PROJECT } from './project.const';
import { ProjectService } from './project.service';
import {
  initialProjectState,
  projectAdapter,
  projectReducer,
} from './store/project.reducer';

describe('ProjectService weekly project duplication', () => {
  it('creates independent copies of a planned task and its cancelled child', async () => {
    const nowUtc = Date.UTC(2026, 10, 25, 12);
    const time = { nowUtc, interval: { lowerUtc: nowUtc, upperUtc: nowUtc } };
    const project = {
      ...DEFAULT_PROJECT,
      id: 'original',
      title: 'Source',
      taskIds: ['R'],
    };
    const plan = { clientId: 'local-client', opId: 'plan-parent' };
    const cancel = { clientId: 'local-client', opId: 'cancel-child' };
    const priorWeek = getProductWeek(Date.UTC(2026, 10, 18, 12));
    const parent: Task = {
      ...DEFAULT_TASK,
      id: 'R',
      title: 'Planned parent',
      projectId: project.id,
      created: priorWeek.startUtc,
      subTaskIds: ['S'],
      weeklyPlanning: {
        format: 1,
        revision: {
          rank: { m: 1, idM: plan, a: 0, idA: null },
          origin: plan,
          acceptedAtUtc: nowUtc,
          cutoff: 'before',
        },
        assignment: { ...getProductWeek(nowUtc), assignmentId: plan.opId },
      },
      weeklyFieldOrigins: { title: { clientId: 'local-client', opId: 'title-parent' } },
    };
    const child: Task = {
      ...DEFAULT_TASK,
      id: 'S',
      title: 'Cancelled child',
      projectId: project.id,
      parentId: parent.id,
      created: priorWeek.startUtc,
      isDone: true,
      wontDoOn: nowUtc,
      doneOn: nowUtc,
      weeklyPlanning: {
        format: 1,
        revision: {
          rank: { m: 2, idM: cancel, a: 0, idA: null },
          origin: cancel,
          acceptedAtUtc: nowUtc,
          cutoff: 'none',
        },
        cancellation: { transitionId: cancel.opId, reason: 'No longer needed' },
        lastReturn: {
          assignmentId: 'priorAssignment',
          endUtc: priorWeek.endUtc,
          endDate: priorWeek.endDate,
          zone: priorWeek.zone,
        },
      },
      weeklyReturnNotes: {
        priorAssignment: {
          noteId: 'return-note',
          revision: { clientId: 'local-client', opId: 'return-note' },
          reason: 'Waiting for an input',
        },
      },
      weeklyFieldOrigins: { title: { clientId: 'local-client', opId: 'title-child' } },
    };
    TestBed.configureTestingModule({
      imports: [
        StoreModule.forRoot(
          {
            appState: appStateReducer,
            menuTree: menuTreeReducer,
            note: noteReducer,
            projects: projectReducer,
            section: sectionReducer,
            tag: tagReducer,
            tasks: taskReducer,
          },
          {
            initialState: {
              projects: projectAdapter.addOne(project, initialProjectState),
              tasks: {
                ...initialTaskState,
                ids: [parent.id, child.id],
                entities: { [parent.id]: parent, [child.id]: child },
              },
            },
            metaReducers: [taskSharedCrudMetaReducer],
          },
        ),
      ],
      providers: [
        provideRouter([]),
        { provide: LOCAL_ACTIONS, useValue: EMPTY },
        { provide: ArchiveService, useValue: {} },
        { provide: TaskArchiveService, useValue: {} },
        { provide: TaskFocusService, useValue: {} },
        { provide: MatDialog, useValue: {} },
        { provide: SnackService, useValue: {} },
        { provide: TimeTrackingService, useValue: {} },
        { provide: GlobalTrackingIntervalService, useValue: { tick$: EMPTY } },
        { provide: ImexViewService, useValue: { isDataImportInProgress$: EMPTY } },
        {
          provide: GlobalConfigService,
          useValue: { appFeatures: signal({ isTimeTrackingEnabled: true }) },
        },
        { provide: WorkContextService, useValue: { activeWorkContextTypeAndId$: EMPTY } },
        { provide: TranslateService, useValue: { instant: () => ' (copy)' } },
        {
          provide: DateService,
          useValue: { todayStr: () => '2026-11-25', getStartOfNextDayDiffMs: () => 0 },
        },
      ],
    });
    const service = TestBed.inject(ProjectService);
    const entities$ = TestBed.inject(Store).select(selectTaskEntities);
    const sourceEntities = await firstValueFrom(entities$);
    const sourceBytes = JSON.stringify([
      sourceEntities[parent.id],
      sourceEntities[child.id],
    ]);
    expect(getWeeklyState(parent, time)).toBe('planned');
    expect(getWeeklyState(child, time)).toBe('cancelled');
    expect(getLastReturn(child, time)).toEqual(
      jasmine.objectContaining({
        endDate: priorWeek.endDate,
        reason: 'Waiting for an input',
      }),
    );

    const copyProjectId = await service.duplicateProject(project.id);

    const copyProject = await firstValueFrom(service.getByIdOnce$(copyProjectId));
    const entities = await firstValueFrom(entities$);
    const copyParentId = copyProject?.taskIds[0];
    const copyParent = copyParentId ? entities[copyParentId] : undefined;
    const copyChildId = copyParent?.subTaskIds[0];
    const copyChild = copyChildId ? entities[copyChildId] : undefined;
    if (!copyParent || !copyChild) throw new Error('Expected a copied parent and child');
    expect(
      new Set([
        project.id,
        parent.id,
        child.id,
        copyProjectId,
        copyParent.id,
        copyChild.id,
      ]).size,
    ).toBe(6);
    expect(copyParent.projectId).toBe(copyProjectId);
    expect(copyChild.projectId).toBe(copyProjectId);
    expect(copyParent.subTaskIds).toEqual([copyChild.id]);
    expect(copyChild.parentId).toBe(copyParent.id);
    expect(JSON.stringify([entities[parent.id], entities[child.id]])).toBe(sourceBytes);

    const copyParentState = getWeeklyState(copyParent, time);
    if (copyParentState !== 'backlog') {
      throw new Error(
        `Expected parent copy ${copyParent.id} in backlog, received ${copyParentState} ` +
          `(project ${copyProjectId}, child ${copyChild.id})`,
      );
    }
    for (const task of [copyParent, copyChild]) {
      expect(Object.hasOwn(task, 'weeklyPlanning')).toBeFalse();
      expect(Object.hasOwn(task, 'weeklyReturnNotes')).toBeFalse();
      expect(Object.hasOwn(task, 'weeklyFieldOrigins')).toBeFalse();
    }
    expect(copyChild.isDone).toBeFalse();
    expect(copyChild.wontDoOn).toBeUndefined();
    expect(copyChild.doneOn).toBeUndefined();
  });
});
