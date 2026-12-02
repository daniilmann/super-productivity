import { EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { EffectSources } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { TranslateService } from '@ngx-translate/core';
import { firstValueFrom } from 'rxjs';
import { extractActionPayload } from '../../../op-log/core/operation.types';
import { STORE_NAMES } from '../../../op-log/persistence/db-keys.const';
import type { DbTxMode, OpLogTx } from '../../../op-log/persistence/op-log-db-adapter';
import { OperationLogStoreService } from '../../../op-log/persistence/operation-log-store.service';
import { OperationWriteFlushService } from '../../../op-log/sync/operation-write-flush.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../../../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { allDataWasLoaded } from '../../../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import { T } from '../../../t.const';
import { updateGlobalConfigSection } from '../../config/store/global-config.actions';
import { INBOX_PROJECT } from '../../project/project.const';
import { ProjectService } from '../../project/project.service';
import { TaskInternalEffects } from '../store/task-internal.effects';
import { selectTaskEntities } from '../store/task.selectors';
import { TaskBulkActionService } from '../task-bulk-action.service';
import { TaskMultiSelectService } from '../task-multi-select.service';
import type { Task, TaskWithReminderData } from '../task.model';
import { TaskService } from '../task.service';
import { isKnownWeeklyPlanning } from './weekly-task-state';
import { WeeklyTaskService } from './weekly-task.service';

import {
  recoveryTestTime as now,
  openReminderTestDialog,
  setupNativeRecovery,
} from './weekly-native-recovery-fixture.spec';

const remindAt = now - 60_000;
const reminder = { deadlineDay: '2026-12-30', deadlineRemindAt: remindAt };
const turn = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
describe('native task completion after capture and rendering', () => {
  let harness: SyncFuzzHarness;
  let source: FuzzDevice;
  let injector: EnvironmentInjector;
  let log: OperationLogStoreService;
  let store: Store;
  let tasks: TaskService;
  let fixture: Awaited<ReturnType<typeof setupNativeRecovery>>;
  let rendered: typeof fixture.rendered;

  beforeEach(async () => {
    fixture = await setupNativeRecovery();
    ({ harness, source, log, store, rendered, injector, tasks } = fixture);
  });

  afterEach(() => {
    fixture.destroy();
  });

  const task = (id: string): Task => store.selectSignal(selectTaskEntities)()[id] as Task;
  const flush = (): Promise<void> =>
    TestBed.inject(OperationWriteFlushService).flushPendingWrites();

  const plan = async (id: string): Promise<void> => {
    const weekly = injector.get(WeeklyTaskService);
    const overview = await weekly.readOverview();
    const row = overview.rows.find(({ taskId }) => taskId === id);
    if (!row) throw new Error('Expected the task in the weekly overview');
    await weekly.executeActiveLifecycle({
      kind: 'plan',
      taskId: id,
      week: overview.week,
      requestId: 'native-recovery-test',
      expectedToken: row.lifecycleToken,
    });
  };

  const rejectNextAppend = (id: string): (() => number) => {
    let armed = false;
    let rejected = 0;
    const append = log.appendWithVectorClockOverwrite.bind(log);
    spyOn(log, 'appendWithVectorClockOverwrite').and.callFake(async (op, ...rest) => {
      armed =
        !rejected &&
        op.entityId === id &&
        !!extractActionPayload(op.payload)['weeklyOutcome'];
      return append(op, ...rest);
    });
    const transaction = source.db.transaction.bind(source.db);
    spyOn(source.db, 'transaction').and.callFake(
      <U>(stores: string[], mode: DbTxMode, run: (tx: OpLogTx) => Promise<U>) =>
        transaction(stores, mode, async (tx) => {
          if (armed && mode === 'readwrite' && stores.includes(STORE_NAMES.OPS)) {
            armed = false;
            await run(tx);
            rejected++;
            throw new DOMException('Abort pending operation append', 'AbortError');
          }
          return run(tx);
        }),
    );
    return () => rejected;
  };

  const lifecycleIds = async (after: number): Promise<(string | undefined)[]> =>
    (await log.getOpsAfterSeq(after))
      .filter(({ op }) => extractActionPayload(op.payload)['weeklyOutcome'])
      .map(({ op }) => op.entityId);

  const asReminder = (id: string): TaskWithReminderData => ({
    ...task(id),
    isDeadlineReminder: true,
    reminderData: { remindAt },
  });

  const bulkSelection = (ids: string[]): TaskBulkActionService => {
    ids.forEach((id) => {
      injector.get(TaskMultiSelectService).toggle(id);
    });
    return injector.get(TaskBulkActionService);
  };

  it('refuses to complete the project on an uncommitted reopen, then moves after hydration', async () => {
    const projects = injector.get(ProjectService);
    let projectId = '';
    let parent = '';
    let child = '';
    let before = 0;
    const complete = async (): Promise<boolean> => {
      const info = await projects.getCompletionInfo(projectId);
      const accepted = await projects.moveTasksToInbox(
        info.topLevelTasksWithUnfinishedWork,
      );
      if (accepted === false) return false;
      projects.complete(projectId, now);
      await flush();
      return true;
    };
    await harness.as(source, async () => {
      store.dispatch(allDataWasLoaded());
      projectId = projects.add({ title: 'Source' });
      parent = tasks.add('Parent', false, { projectId });
      child = tasks.addSubTaskTo(parent, { title: 'Child' });
      await plan(parent);
      expect(await tasks.setDone(parent)).toBeTrue();
      before = await log.getLastSeq();
      const rejected = rejectNextAppend(parent);
      expect(await complete()).toBeFalse();
      expect(rejected()).toBe(1);
      expect(task(parent).isDone).toBeFalse();
      expect(await complete()).toBeFalse();
      expect(task(parent).projectId).toBe(projectId);
      expect(task(child).projectId).toBe(projectId);
      expect(
        (await firstValueFrom(projects.getByIdOnce$(projectId)))?.isArchived,
      ).toBeFalse();
      expect(await log.getOpsAfterSeq(before)).toEqual([]);
    });
    await harness.restart(source);
    await harness.as(source, async () => {
      store.dispatch(allDataWasLoaded());
      expect(task(parent).isDone).toBeTrue();
      expect(await complete()).toBeTrue();
      expect(await lifecycleIds(before)).toEqual([parent]);
      expect(task(parent).projectId).toBe(INBOX_PROJECT.id);
      expect(task(child).projectId).toBe(INBOX_PROJECT.id);
    });
  }, 15_000);

  it('keeps a failed reminder in the same dialog across another arrival and retries after hydration', async () => {
    let a = '';
    let b = '';
    let before = 0;
    const setDone = spyOn(tasks, 'setDone').and.callThrough();
    const view = await harness.as(source, async () => {
      store.dispatch(allDataWasLoaded());
      a = tasks.add('Failed reminder', false, reminder);
      b = tasks.add('Other reminder', false, reminder);
      await plan(a);
      before = await log.getLastSeq();
      const opened = openReminderTestDialog(injector, [asReminder(a)]);
      const rejected = rejectNextAppend(a);
      opened.dialog.markTaskAsDone(asReminder(a));
      expect(await setDone.calls.mostRecent().returnValue).toBeFalse();
      expect(rejected()).toBe(1);
      expect(task(a).isDone).toBeTrue();
      expect(await lifecycleIds(before)).toEqual([]);
      opened.active.next([asReminder(b)]);
      expect(opened.dialog.taskIds$.value).toEqual([a, b]);
      expect(opened.close).not.toHaveBeenCalled();
      return opened;
    });
    try {
      await harness.restart(source);
      await harness.as(source, async () => {
        store.dispatch(allDataWasLoaded());
        expect(task(a).isDone).toBeFalse();
        view.dialog.markTaskAsDone(asReminder(a));
        expect(await setDone.calls.mostRecent().returnValue).toBeTrue();
        await flush();
        expect(await lifecycleIds(before)).toEqual([a]);
        expect(view.dialog.taskIds$.value).toEqual([b]);
        expect(view.close).not.toHaveBeenCalled();
      });
    } finally {
      await harness.as(source, () => {
        view.destroy();
        return Promise.resolve();
      });
    }
  }, 15_000);

  it('reconciles an independently completed reminder when admission settles with no worker tick', async () => {
    await harness.as(source, async () => {
      store.dispatch(allDataWasLoaded());
      const a = tasks.add('Awaiting close', false, reminder);
      const b = tasks.add('Other reminder', false, reminder);
      await plan(a);
      const view = openReminderTestDialog(injector, [asReminder(a)]);
      const setDone = spyOn(tasks, 'setDone').and.callThrough();
      try {
        view.dialog.markTaskAsDone(asReminder(a));
        await harness.dispatch(
          TaskSharedActions.updateTask({
            task: { id: a, changes: { isDone: true } },
          }),
        );
        expect(await setDone.calls.mostRecent().returnValue).toBeFalse();
        expect(view.close).toHaveBeenCalledTimes(1);
        expect(task(b).isDone).toBeFalse();
      } finally {
        view.destroy();
      }
    });
  }, 15_000);

  for (const weeklyParent of [false, true]) {
    it(`counts one actual auto-close of a selected ${weeklyParent ? 'weekly' : 'ordinary'} parent`, async () => {
      await harness.as(source, async () => {
        store.dispatch(allDataWasLoaded());
        TestBed.inject(EffectSources).addEffects(injector.get(TaskInternalEffects));
        await harness.dispatch(
          updateGlobalConfigSection({
            sectionKey: 'tasks',
            sectionCfg: { isAutoMarkParentAsDone: true },
          }),
        );
        const parent = tasks.add('Parent', false);
        const child = tasks.addSubTaskTo(parent, { title: 'Last child' });
        if (weeklyParent) await plan(parent);
        await flush();
        const before = await log.getLastSeq();
        await bulkSelection([parent, child]).markDone();
        await flush();
        expect(task(parent).isDone).toBeTrue();
        expect(task(child).isDone).toBeTrue();
        const ops = (await log.getOpsAfterSeq(before)).map(({ op }) => op);
        expect(ops.map(({ entityId }) => entityId)).toEqual([child, parent]);
        if (weeklyParent) {
          expect(extractActionPayload(ops[1].payload)['weeklyOutcome']).toEqual(
            jasmine.objectContaining({ origin: 'auto' }),
          );
          const weekly = task(parent).weeklyPlanning;
          expect(isKnownWeeklyPlanning(weekly) && weekly.revision.rank.idA?.opId).toBe(
            ops[1].id,
          );
        }
        await turn(125);
        expect(rendered.calls.mostRecent().args[1].data).toEqual(
          jasmine.objectContaining({
            type: 'SUCCESS',
            translateParams: { count: 2 },
          }),
        );
      });
    }, 15_000);
  }

  it('counts a competing manual parent close separately from the selected child', async () => {
    await harness.as(source, async () => {
      store.dispatch(allDataWasLoaded());
      TestBed.inject(EffectSources).addEffects(injector.get(TaskInternalEffects));
      await harness.dispatch(
        updateGlobalConfigSection({
          sectionKey: 'tasks',
          sectionCfg: { isAutoMarkParentAsDone: true },
        }),
      );
      const parent = tasks.add('Parent', false);
      const child = tasks.addSubTaskTo(parent, { title: 'Child' });
      await plan(child);
      const before = await log.getLastSeq();
      const done = bulkSelection([parent, child]).markDone();
      await harness.dispatch(
        TaskSharedActions.updateTask({
          task: { id: parent, changes: { isDone: true } },
        }),
      );
      await done;
      expect((await log.getOpsAfterSeq(before)).map(({ op }) => op.entityId)).toEqual([
        parent,
        child,
      ]);
      await turn(125);
      expect(rendered.calls.mostRecent().args[1].data).toEqual(
        jasmine.objectContaining({
          type: 'ERROR',
          translateParams: { count: 1 },
        }),
      );
    });
  }, 15_000);

  it('moves an already-open weekly tree and keeps normal legacy completion and reopen', async () => {
    await harness.as(source, async () => {
      store.dispatch(allDataWasLoaded());
      const projects = injector.get(ProjectService);
      const projectId = projects.add({ title: 'Source' });
      const parent = tasks.add('Open parent', false, { projectId });
      const child = tasks.addSubTaskTo(parent, { title: 'Ordinary child' });
      await plan(parent);
      const before = await log.getLastSeq();
      expect(tasks.setDone(child)).toBeUndefined();
      expect(task(child).isDone).toBeTrue();
      expect(tasks.setUnDone(child)).toBeUndefined();
      expect(task(child).isDone).toBeFalse();
      const info = await projects.getCompletionInfo(projectId);
      expect(
        await projects.moveTasksToInbox(info.topLevelTasksWithUnfinishedWork),
      ).not.toBeFalse();
      await flush();
      expect(await lifecycleIds(before)).toEqual([]);
      expect(task(parent).projectId).toBe(INBOX_PROJECT.id);
      expect(task(child).projectId).toBe(INBOX_PROJECT.id);
    });
  }, 15_000);

  it('shows the saved count with the sticky reload action when B fails to append and recovers', async () => {
    let a = '';
    let b = '';
    let before = 0;
    await harness.as(source, async () => {
      store.dispatch(allDataWasLoaded());
      a = tasks.add('A', false);
      b = tasks.add('B', false);
      await plan(a);
      await plan(b);
      before = await log.getLastSeq();
      const rejected = rejectNextAppend(b);
      const instant = spyOn(TestBed.inject(TranslateService), 'instant').and.callFake(
        (key, params) =>
          key === T.F.TASK.MULTI_SELECT.S.LIFECYCLE_PARTIAL
            ? `${String(params?.['count'])} saved`
            : key,
      );
      await bulkSelection([a, b]).markDone();
      expect(rejected()).toBe(1);
      expect(task(a).isDone).toBeTrue();
      expect(task(b).isDone).toBeTrue();
      expect(await lifecycleIds(before)).toEqual([a]);
      await turn(125);
      expect(rendered).toHaveBeenCalledTimes(1);
      const { actionStr, config, detail, actionFn } =
        rendered.calls.mostRecent().args[1].data;
      expect(actionStr).toBe(T.PS.RELOAD);
      expect(config?.duration).toBe(0);
      expect(actionFn).toEqual(jasmine.any(Function));
      expect(detail?.()).toBe('1 saved');
      expect(instant).toHaveBeenCalledWith(T.F.TASK.MULTI_SELECT.S.LIFECYCLE_PARTIAL, {
        count: 1,
      });
    });
    await harness.restart(source);
    await harness.as(source, async () => {
      expect(task(a).isDone).toBeTrue();
      store.dispatch(allDataWasLoaded());
      expect(task(b).isDone).toBeFalse();
      expect(await tasks.setDone(b)).toBeTrue();
      expect(await lifecycleIds(before)).toEqual([a, b]);
    });
  }, 15_000);
});
