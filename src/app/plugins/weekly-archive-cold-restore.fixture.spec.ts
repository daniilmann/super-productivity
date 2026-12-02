import { TestBed } from '@angular/core/testing';
import { ReducerManager, Store } from '@ngrx/store';
import type {
  AcceptedRef,
  WeeklyIframeMethods,
  WeeklyTaskCommand,
} from '@super-productivity/plugin-api';
import {
  LAYOUT_FEATURE_NAME,
  layoutReducer,
} from '../core-ui/layout/store/layout.reducer';
import { ArchiveDbAdapter } from '../core/persistence/archive-db-adapter.service';
import { ArchiveService } from '../features/archive/archive.service';
import { INBOX_PROJECT } from '../features/project/project.const';
import { addSubTask } from '../features/tasks/store/task.actions';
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
import { OperationLogDownloadService } from '../op-log/sync/operation-log-download.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { archive } from '../op-log/testing/integration/weekly-restore-replay.fixture.spec';
import { allDataWasLoaded } from '../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';
import { withWeeklyDocument } from './weekly-archive-reopen-document.fixture.spec';

const now = Date.parse('2026-07-26T14:00:00Z');
export const rootId = 'restore-root';
export const childId = 'restore-child';
export const participantIds = [rootId, childId];

export const task = (id: string, fields: Partial<Task> = {}): Task => ({
  ...DEFAULT_TASK,
  id,
  title: id,
  projectId: INBOX_PROJECT.id,
  created: now - 60_000,
  ...fields,
});

export const active = (): ReturnType<typeof selectTaskFeatureState> =>
  TestBed.inject(Store).selectSignal(selectTaskFeatureState)();
export const log = (): OperationLogStoreService =>
  TestBed.inject(OperationLogStoreService);
export const archives = (): ArchiveDbAdapter => TestBed.inject(ArchiveDbAdapter);

const requireAccepted = (
  reply: Awaited<ReturnType<WeeklyIframeMethods['sendWeeklyTaskIntent']>>,
): AcceptedRef => {
  if (reply.state !== 'accepted')
    throw new Error(`Expected an accepted restore, received ${JSON.stringify(reply)}`);
  return reply;
};

export const readIntent = async (
  api: WeeklyIframeMethods,
): Promise<WeeklyTaskCommand> => {
  const { rows, restorePreview, timeStatus } = await api.getWeeklyTaskOverview({
    restoreTaskId: rootId,
  });
  const row = rows.find(({ taskId }) => taskId === rootId);
  if (row?.source !== 'archive' || !restorePreview?.ok)
    throw new Error(
      `Expected an archive preview, source=${row?.source ?? 'missing'}, preview=${JSON.stringify(restorePreview)}, time=${timeStatus}`,
    );
  expect(restorePreview.value.participantIds).toEqual(
    jasmine.arrayWithExactContents(participantIds),
  );
  return {
    version: 1,
    kind: 'reopen',
    taskId: rootId,
    requestId: 'reopen-archived-tree',
    expectedToken: row.lifecycleToken,
    restoreToken: restorePreview.value.token,
  };
};

export const submit = (
  api: WeeklyIframeMethods,
  intent: WeeklyTaskCommand,
): Promise<AcceptedRef> =>
  api.sendWeeklyTaskIntent({ mode: 'submit', intent }, 'submit').then(requireAccepted);

export const restore = (): Promise<AcceptedRef> =>
  withWeeklyDocument(async (api) => submit(api, await readIntent(api)));

export const restoreRows = async (after: number): Promise<OperationLogEntry[]> =>
  (await log().getOpsAfterSeq(after)).filter(({ op }) => op.entityType === 'TASK');

export const originalRestore = async (after: number): Promise<OperationLogEntry> => {
  const entries = await restoreRows(after);
  expect(entries).toHaveSize(1);
  const entry = entries.at(0);
  if (!entry || entry.op.actionType !== ActionType.TASK_SHARED_RESTORE)
    throw new Error('Expected the original TASK restore in OPS');
  expect(entry).toEqual(
    jasmine.objectContaining({
      source: 'local',
      op: jasmine.objectContaining({ entityId: rootId, opType: OpType.Update }),
    }),
  );
  return entry;
};

export const expectTree = async (phase: string): Promise<void> => {
  const { ids, entities } = active();
  expect(ids.filter((id) => id === rootId || id === childId))
    .withContext(phase)
    .toEqual(jasmine.arrayWithExactContents(participantIds));
  expect(entities[rootId])
    .withContext(phase)
    .toEqual(
      jasmine.objectContaining({
        id: rootId,
        isDone: false,
        subTaskIds: [childId],
      }),
    );
  expect(entities[childId])
    .withContext(phase)
    .toEqual(
      jasmine.objectContaining({
        id: childId,
        isDone: true,
        parentId: rootId,
      }),
    );
  await withWeeklyDocument(async (api) => {
    const { rows } = await api.getWeeklyTaskOverview();
    expect(rows.filter(({ taskId }) => participantIds.includes(taskId)))
      .withContext(phase)
      .toEqual(
        jasmine.arrayWithExactContents([
          jasmine.objectContaining({
            taskId: rootId,
            source: 'active',
            state: 'backlog',
          }),
          jasmine.objectContaining({
            taskId: childId,
            source: 'active',
            state: 'closed',
          }),
        ]),
      );
  });
};

export const expectArchived = async (
  youngIds: string[],
  oldIds: string[],
  phase: string,
): Promise<void> => {
  const parts = await Promise.all([
    archives().loadArchiveYoung(),
    archives().loadArchiveOld(),
  ]);
  expect(parts.map((part) => [...(part?.task.ids ?? [])].sort()))
    .withContext(phase)
    .toEqual([[...youngIds].sort(), [...oldIds].sort()]);
  expect(parts.map((part) => Object.keys(part?.task.entities ?? {}).sort()))
    .withContext(phase)
    .toEqual([[...youngIds].sort(), [...oldIds].sort()]);
};

export const expectSaved = (
  ref: AcceptedRef['ref'],
  confirmedAt: number,
): Promise<void> =>
  withWeeklyDocument(async (api) => {
    expect(await api.getWeeklyTaskSaveState(ref)).toEqual({
      state: 'saved',
      sync: 'ok',
      resultId: ref.resultId,
      savedAt: confirmedAt,
    });
  });

interface ArchiveRestoreFixture {
  readonly harness: SyncFuzzHarness;
  readonly author: FuzzDevice;
  boot: (device: FuzzDevice) => Promise<void>;
  start: (name: string) => Promise<FuzzDevice>;
  addRoot: (root: Task) => Promise<void>;
  createClosedTree: () => Promise<void>;
  archiveTree: () => Promise<void>;
  createAndArchiveTree: () => Promise<void>;
  seedSplitTree: (duplicateChild: boolean) => Promise<void>;
}

export const useArchiveRestoreHarness = (
  createHarness = (): Promise<SyncFuzzHarness> => SyncFuzzHarness.create(),
): ArchiveRestoreFixture => {
  let harness: SyncFuzzHarness;
  let author: FuzzDevice;

  const boot = async (device: FuzzDevice): Promise<void> => {
    await harness.restart(device);
    // DataInitService signals completion after hydrateStore returns.
    await harness.as(device, () => harness.dispatch(allDataWasLoaded()));
  };

  const start = async (name: string): Promise<FuzzDevice> => {
    const device = await harness.addDevice(name);
    await device.db.put(STORE_NAMES.CLIENT_ID, device.clientId, SINGLETON_KEY);
    await boot(device);
    return device;
  };

  beforeEach(async () => {
    harness = await createHarness();
    const monotonicStart = performance.now();
    (Date.now as jasmine.Spy<typeof Date.now>).and.callFake(
      () => now + Math.floor(performance.now() - monotonicStart),
    );
    author = await start('ArchiveAuthor');
    TestBed.inject(ReducerManager).addReducer(LAYOUT_FEATURE_NAME, layoutReducer);
    await harness.as(author, async () => {
      await addRoot(task('snapshot-anchor'));
      expect(
        (
          await TestBed.inject(OperationLogDownloadService).downloadRemoteOps(
            author.client,
          )
        ).success,
      ).toBeTrue();
    });
  });

  afterEach(() => {
    for (const device of harness.devices) device.db.close();
    SyncFuzzHarness.dispose();
  });

  const addRoot = (root: Task): Promise<void> =>
    harness.dispatch(
      TaskSharedActions.addTask({
        task: root,
        workContextType: WorkContextType.PROJECT,
        workContextId: INBOX_PROJECT.id,
        isAddToBacklog: false,
        isAddToBottom: false,
      }),
    );

  const createClosedTree = async (): Promise<void> => {
    await addRoot(task(rootId));
    await harness.dispatch(
      addSubTask({ task: task(childId, { parentId: rootId }), parentId: rootId }),
    );
    for (const id of participantIds) {
      await harness.dispatch(
        TaskSharedActions.updateTask({
          task: { id, changes: { isDone: true, doneOn: now } },
        }),
      );
    }
  };

  const archiveTree = async (): Promise<void> => {
    const root = active().entities[rootId];
    const child = active().entities[childId];
    if (!root || !child) throw new Error('Expected the tasks before native archiving');
    // TaskService persists via ArchiveService before dispatching the removal.
    const tree = { ...root, subTasks: [child] };
    await TestBed.inject(ArchiveService).moveTasksToArchiveAndFlushArchiveIfDue([tree]);
    await harness.dispatch(TaskSharedActions.moveToArchive({ tasks: [tree] }));
  };

  const createAndArchiveTree = async (): Promise<void> => {
    await createClosedTree();
    await archiveTree();
  };

  const seedSplitTree = (duplicateChild: boolean): Promise<void> => {
    const child = task(childId, { parentId: rootId, isDone: true, doneOn: now });
    const root = task(rootId, { isDone: true, doneOn: now, subTaskIds: [childId] });
    return archives().saveArchivesAtomic(
      archive(root, ...(duplicateChild ? [child] : [])),
      archive(child),
    );
  };

  return {
    get harness() {
      return harness;
    },
    get author() {
      return author;
    },
    boot,
    start,
    addRoot,
    createClosedTree,
    archiveTree,
    createAndArchiveTree,
    seedSplitTree,
  };
};
