import { TestBed } from '@angular/core/testing';
import { type Action, ReducerManager, Store } from '@ngrx/store';
import type {
  AcceptedRef,
  WeeklyIframeMethods,
  WeeklyTaskCommand,
  WeeklyTaskOverviewRow,
  WeeklyTaskRestorePreview,
} from '@super-productivity/plugin-api';
import {
  LAYOUT_FEATURE_NAME,
  layoutReducer,
} from '../core-ui/layout/store/layout.reducer';
import { ArchiveDbAdapter } from '../core/persistence/archive-db-adapter.service';
import type { ArchiveModel } from '../features/archive/archive.model';
import { INBOX_PROJECT } from '../features/project/project.const';
import { selectProjectFeatureState } from '../features/project/store/project.selectors';
import { selectTaskFeatureState } from '../features/tasks/store/task.selectors';
import { DEFAULT_TASK, type Task } from '../features/tasks/task.model';
import { WorkContextType } from '../features/work-context/work-context.model';
import {
  ActionType,
  OpType,
  type OperationLogEntry,
} from '../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { allDataWasLoaded } from '../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';
import type { RootState } from '../root-store/root-state';
import { ServerClock } from './save-confirmation/server-clock';
import { withWeeklyDocument } from './weekly-archive-reopen-document.fixture.spec';

const cutoff = Date.parse('2026-07-26T21:00:00.000Z');
const priorReturn = {
  assignmentId: 'original-assignment',
  endUtc: cutoff,
  endDate: '2026-07-27',
  zone: 'Europe/Moscow',
};
const startUtc = Date.parse('2026-07-19T21:00:00.000Z');
const origin = { clientId: 'original-device', opId: priorReturn.assignmentId };
const archivedRoot: Task = {
  ...DEFAULT_TASK,
  id: 'R',
  title: 'Review the plan',
  projectId: INBOX_PROJECT.id,
  created: startUtc,
  weeklyPlanning: {
    format: 1,
    revision: {
      rank: { m: 1, idM: origin, a: 0, idA: null },
      origin,
      acceptedAtUtc: startUtc,
      cutoff: 'none',
    },
    assignment: { ...priorReturn, startUtc },
  },
};

const archive = (...tasks: Task[]): ArchiveModel => ({
  task: {
    ids: tasks.map(({ id }) => id),
    entities: Object.fromEntries(tasks.map((task) => [task.id, task])),
  },
  timeTracking: { project: {}, tag: {} },
  lastTimeTrackingFlush: 0,
});

const reopen = (
  taskId: string,
  expectedToken: string,
  restoreToken?: string,
): WeeklyTaskCommand => ({
  version: 1,
  kind: 'reopen',
  taskId,
  requestId: `reopen-${taskId}`,
  expectedToken,
  ...(restoreToken !== undefined && { restoreToken }),
});

const submit = async (
  api: WeeklyIframeMethods,
  intent: WeeklyTaskCommand,
): Promise<AcceptedRef> => {
  const result = await api.sendWeeklyTaskIntent({ mode: 'submit', intent }, 'submit');
  if (result.state !== 'accepted') throw new Error('Expected an accepted reopen');
  return result;
};

const readArchive = async (
  api: WeeklyIframeMethods,
  taskId: string,
): Promise<{
  row: WeeklyTaskOverviewRow;
  preview: Extract<WeeklyTaskRestorePreview, { ok: true }>['value'];
}> => {
  const { rows, restorePreview } = await api.getWeeklyTaskOverview({
    restoreTaskId: taskId,
  });
  const row = rows.find((item) => item.taskId === taskId);
  if (!row || !restorePreview?.ok)
    throw new Error('Expected the archive row and its preview');
  expect(row.source).toBe('archive');
  expect(row.availableActions).toContain('reopen');
  return { row, preview: restorePreview.value };
};

describe('weekly reopen through the mounted task API', () => {
  let harness: SyncFuzzHarness;
  let device: FuzzDevice;
  let store: Store<RootState>;
  let archiveDb: ArchiveDbAdapter;
  let log: OperationLogStoreService;

  beforeEach(async () => {
    harness = await SyncFuzzHarness.create();
    device = await harness.addDevice('WeeklyArchiveReopen');
    await device.db.put(STORE_NAMES.CLIENT_ID, device.clientId, SINGLETON_KEY);
    await harness.restart(device);
    store = TestBed.inject<Store<RootState>>(Store);
    archiveDb = TestBed.inject(ArchiveDbAdapter);
    log = TestBed.inject(OperationLogStoreService);
    TestBed.inject(ReducerManager).addReducer(LAYOUT_FEATURE_NAME, layoutReducer);
  });

  afterEach(() => {
    device.db.close();
    SyncFuzzHarness.dispose();
  });

  const setTime = (now: number): void => {
    (Date.now as jasmine.Spy<typeof Date.now>).and.returnValue(now);
    spyOn(TestBed.inject(ServerClock), 'nowInterval').and.returnValue({
      lowerUtc: now,
      upperUtc: now,
    });
  };

  const addActive = (task: Task): Promise<void> =>
    harness.dispatch(
      TaskSharedActions.addTask({
        task,
        workContextType: WorkContextType.PROJECT,
        workContextId: task.projectId,
        isAddToBacklog: false,
        isAddToBottom: false,
      }),
    );

  const expectTaskWrite = async (
    after: number,
    { ref }: AcceptedRef,
    entityId: string,
    actionType: ActionType = ActionType.TASK_SHARED_RESTORE,
  ): Promise<OperationLogEntry[]> => {
    const entries = await log.getOpsAfterSeq(after);
    expect(entries).toEqual([
      jasmine.objectContaining({
        source: 'local',
        op: jasmine.objectContaining({
          id: ref.opId,
          actionType,
          entityId,
          entityType: 'TASK',
          opType: OpType.Update,
        }),
      }),
    ]);
    return entries;
  };

  for (const { now, label, expectedReturn } of [
    { now: cutoff - 1, label: 'one millisecond before cutoff', expectedReturn: null },
    { now: cutoff, label: 'exactly at cutoff', expectedReturn: priorReturn },
  ]) {
    it(`reopens a single young archive task ${label} and reconciles the recorded operation`, async () => {
      setTime(now);
      await harness.as(device, async () => {
        store.dispatch(allDataWasLoaded());
        await archiveDb.saveArchivesAtomic(archive(archivedRoot), archive());
        const active = store.selectSignal(selectTaskFeatureState);
        const taskId = archivedRoot.id;
        const before = await log.getLastSeq();
        const submitted = await withWeeklyDocument(async (api) => {
          const { row, preview } = await readArchive(api, taskId);
          expect(preview.participantIds).toEqual([taskId]);
          const expectedDate = expectedReturn && {
            ...expectedReturn,
            certainty: 'confirmed' as const,
          };
          expect(row.lastReturn).toEqual(expectedDate);
          expect(preview.participants[0].lastReturn).toEqual(expectedDate);
          const intent = reopen(taskId, row.lifecycleToken, preview.token);
          const accepted = await submit(api, intent);
          const { rows: updated } = await api.getWeeklyTaskOverview();
          expect(updated).toEqual([
            jasmine.objectContaining({
              taskId,
              source: 'active',
              state: 'backlog',
              lastReturn: expectedDate,
            }),
          ]);
          return { intent, accepted };
        });
        const restored = active().entities[taskId];
        expect(active().ids).toEqual([taskId]);
        expect(restored?.isDone).toBeFalse();
        expect(restored?.weeklyPlanning?.assignment).toBeUndefined();
        expect(restored?.weeklyPlanning?.lastReturn).toEqual(expectedReturn ?? undefined);
        expect((await archiveDb.loadArchiveYoung())?.task).toEqual(archive().task);
        const entries = await expectTaskWrite(before, submitted.accepted, taskId);

        // A new document and registry force reconciliation to read the recorded OPS.
        const read = spyOn(log, 'getOpById').and.callThrough();
        const reconciled = await withWeeklyDocument((api) =>
          api.sendWeeklyTaskIntent(
            { mode: 'reconcile', intent: submitted.intent },
            'reconcile',
          ),
        );
        expect(reconciled).toEqual(submitted.accepted);
        expect(read).toHaveBeenCalledWith(submitted.accepted.ref.opId);
        expect(await log.getOpsAfterSeq(before)).toEqual(entries);
      });
    }, 15_000);
  }

  it('restores a confirmed tree once, removing both archived copies and keeping the active child', async () => {
    setTime(cutoff + 3_600_000);
    const root: Task = { ...archivedRoot, subTaskIds: ['S'] };
    const child: Task = {
      ...DEFAULT_TASK,
      id: 'S',
      parentId: root.id,
      projectId: root.projectId,
      title: 'Archived child',
      created: startUtc,
    };
    const kept: Task = { ...child, id: 'K', title: 'Active child', dueDay: '2026-07-29' };
    await harness.as(device, async () => {
      store.dispatch(allDataWasLoaded());
      await addActive(kept);
      await archiveDb.saveArchivesAtomic(
        archive(root, child),
        archive(structuredClone(child)),
      );
      const active = store.selectSignal(selectTaskFeatureState);
      const project = store.selectSignal(selectProjectFeatureState);
      const keptBefore = active().entities[kept.id];
      if (!keptBefore) throw new Error('Expected the already active child');
      const before = await log.getLastSeq();
      const taskStore: { dispatch(action: Action): void } = store;
      const dispatch = spyOn(taskStore, 'dispatch').and.callThrough();
      const accepted = await withWeeklyDocument(async (api) => {
        const { row, preview } = await readArchive(api, root.id);
        expect(preview.rootId).toBe(root.id);
        expect(preview.participantIds).toEqual(['K', 'R', 'S']);
        expect(
          preview.participants.map(({ taskId, parentId, active: change, young, old }) => [
            taskId,
            parentId,
            change,
            young,
            old,
          ]),
        ).toEqual([
          ['K', 'R', 'keep', 'keep', 'keep'],
          ['R', null, 'set', 'remove', 'keep'],
          ['S', 'R', 'set', 'remove', 'remove'],
        ]);
        return submit(api, reopen(root.id, row.lifecycleToken, preview.token));
      });

      expect(
        dispatch.calls
          .allArgs()
          .filter(([action]) => action.type === TaskSharedActions.restoreTask.type),
      ).toHaveSize(1);
      await expectTaskWrite(before, accepted, root.id);
      expect([...active().ids].sort()).toEqual(['K', 'R', 'S']);
      expect(active().entities[root.id]).toEqual(
        jasmine.objectContaining({
          id: root.id,
          projectId: root.projectId,
          subTaskIds: [child.id, kept.id],
          isDone: false,
        }),
      );
      expect(active().entities[child.id]).toEqual(jasmine.objectContaining(child));
      expect(active().entities[kept.id]).toEqual(keptBefore);
      expect(project().entities[root.projectId]?.taskIds).toEqual([root.id]);
      expect((await archiveDb.loadArchiveYoung())?.task).toEqual(archive().task);
      expect((await archiveDb.loadArchiveOld())?.task).toEqual(archive().task);
    });
  }, 15_000);

  it('still reopens an active completed task and preserves its recorded return', async () => {
    setTime(cutoff + 3_600_000);
    const completed: Task = {
      ...archivedRoot,
      id: 'active-task',
      isDone: true,
      doneOn: cutoff,
      weeklyPlanning: {
        format: 1,
        revision: {
          rank: { m: 1, idM: origin, a: 0, idA: null },
          origin,
          acceptedAtUtc: cutoff,
          cutoff: 'atOrAfter',
        },
        lastReturn: priorReturn,
      },
    };
    await harness.as(device, async () => {
      store.dispatch(allDataWasLoaded());
      await addActive(completed);
      const before = await log.getLastSeq();
      const accepted = await withWeeklyDocument(async (api) => {
        const { rows } = await api.getWeeklyTaskOverview();
        const row = rows.find(({ taskId }) => taskId === completed.id);
        if (!row) throw new Error('Expected an active task');
        expect(row.source).toBe('active');
        expect(row.state).toBe('closed');
        expect(row.availableActions).toContain('reopen');
        return submit(api, reopen(row.taskId, row.lifecycleToken));
      });
      const current = store.selectSignal(selectTaskFeatureState)().entities[completed.id];
      expect(current?.isDone).toBeFalse();
      expect(current?.weeklyPlanning?.lastReturn).toEqual(priorReturn);
      await expectTaskWrite(
        before,
        accepted,
        completed.id,
        ActionType.TASK_SHARED_UPDATE,
      );
    });
  }, 15_000);
});
