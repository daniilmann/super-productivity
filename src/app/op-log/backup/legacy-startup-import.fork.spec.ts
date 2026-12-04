import { Injector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ofType, provideEffects } from '@ngrx/effects';
import { provideStore, Store } from '@ngrx/store';
import { firstValueFrom, take } from 'rxjs';
import { ArchiveService } from '../../features/archive/archive.service';
import { ClientIdService } from '../../core/util/client-id.service';
import { ArchiveDbAdapter } from '../../core/persistence/archive-db-adapter.service';
import { SnackService } from '../../core/snack/snack.service';
import {
  plannerFeatureKey,
  plannerReducer,
} from '../../features/planner/store/planner.reducer';
import {
  PROJECT_FEATURE_NAME,
  projectReducer,
} from '../../features/project/store/project.reducer';
import { TAG_FEATURE_NAME, tagReducer } from '../../features/tag/store/tag.reducer';
import { TaskTimeSyncService } from '../../features/tasks/task-time-sync.service';
import { TASK_FEATURE_NAME, taskReducer } from '../../features/tasks/store/task.reducer';
import { Task, TaskState } from '../../features/tasks/task.model';
import { TimeTrackingActions } from '../../features/time-tracking/store/time-tracking.actions';
import {
  TIME_TRACKING_FEATURE_KEY,
  timeTrackingReducer,
} from '../../features/time-tracking/store/time-tracking.reducer';
import { WorkContextType } from '../../features/work-context/work-context.model';
import { ImexViewService } from '../../imex/imex-meta/imex-view.service';
import { loadAllData } from '../../root-store/meta/load-all-data.action';
import { taskSharedCrudMetaReducer } from '../../root-store/meta/task-shared-meta-reducers/task-shared-crud.reducer';
import { taskSharedLifecycleMetaReducer } from '../../root-store/meta/task-shared-meta-reducers/task-shared-lifecycle.reducer';
import { TaskSharedActions } from '../../root-store/meta/task-shared.actions';
import { LOCAL_ACTIONS } from '../../util/local-actions.token';
import { ArchiveOperationHandlerEffects } from '../apply/archive-operation-handler.effects';
import { convertOpToAction } from '../apply/operation-converter.util';
import {
  clearDeferredActions,
  operationCaptureMetaReducer,
  setIsApplyingRemoteOps,
  setOperationCaptureService,
} from '../capture/operation-capture.meta-reducer';
import { OperationCaptureService } from '../capture/operation-capture.service';
import { OperationLogEffects } from '../capture/operation-log.effects';
import { LOCK_NAMES } from '../core/operation-log.const';
import { ActionType, OpType } from '../core/operation.types';
import { AppDataComplete } from '../model/model-config';
import { STORE_NAMES } from '../persistence/db-keys.const';
import { IndexedDbOpLogAdapter } from '../persistence/indexed-db-op-log-adapter';
import { OP_LOG_DB_ADAPTER_FACTORY } from '../persistence/op-log-db-adapter.token';
import { DbTxMode, OpLogTx } from '../persistence/op-log-db-adapter';
import { OperationLogCompactionService } from '../persistence/operation-log-compaction.service';
import { OperationLogStoreService } from '../persistence/operation-log-store.service';
import { ImmediateUploadService } from '../sync/immediate-upload.service';
import { LockService } from '../sync/lock.service';
import { OperationWriteFlushService } from '../sync/operation-write-flush.service';
import { SuperSyncStatusService } from '../sync/super-sync-status.service';
import {
  addTaskToAppData,
  appDataToRootState,
  createValidAppData,
  createValidTask,
} from '../validation/state-validity-test-utils';
import { BackupService } from './backup.service';
import { StartupRestoreNotEmptyError } from './empty-startup-journal';
import { StateSnapshotService } from './state-snapshot.service';

class StartupImportDbAdapter extends IndexedDbOpLogAdapter {
  constructor(private readonly onReplacementTransaction: () => void) {
    super();
  }

  override transaction<T>(
    stores: string[],
    mode: DbTxMode,
    run: (tx: OpLogTx) => Promise<T>,
  ): Promise<T> {
    return super.transaction(stores, mode, (tx) => {
      if (
        mode === 'readwrite' &&
        stores.includes(STORE_NAMES.CLIENT_ID) &&
        stores.includes(STORE_NAMES.OPS)
      ) {
        this.onReplacementTransaction();
      }
      return run(tx);
    });
  }
}

describe('BackupService legacy startup import', () => {
  let service: BackupService;
  let store: Store<{ [TASK_FEATURE_NAME]: TaskState }>;
  let journal: OperationLogStoreService;
  let flush: OperationWriteFlushService;
  let adapters: StartupImportDbAdapter[];
  let onReplacementTransaction: (() => void) | undefined;
  let initial: AppDataComplete;
  let imported: AppDataComplete;
  let importedTask: Task;

  const addTask = (task: Task, isExampleTask = false): void => {
    store.dispatch(
      TaskSharedActions.addTask({
        task,
        workContextId: task.projectId,
        workContextType: WorkContextType.PROJECT,
        isAddToBacklog: false,
        isAddToBottom: true,
        isExampleTask,
      }),
    );
  };

  const importOnStartup = (): Promise<void> =>
    service.importCompleteBackup(
      imported,
      true,
      true,
      true,
      false,
      undefined,
      true,
      true,
    );

  const liveTask = async (id: string): Promise<Task | undefined> =>
    firstValueFrom(store.select((state) => state[TASK_FEATURE_NAME].entities[id]));

  // Read from a fresh connection and rebuild from the committed snapshot and tail.
  const replayDurableState = async (): Promise<void> => {
    const readerInjector = Injector.create({
      parent: TestBed.inject(Injector),
      providers: [
        { provide: OperationLogStoreService, useClass: OperationLogStoreService },
      ],
    });
    try {
      const reader = readerInjector.get(OperationLogStoreService);
      const cache = await reader.loadStateCache();
      store.dispatch(
        loadAllData({
          appDataComplete: (cache?.state as AppDataComplete | undefined) ?? initial,
        }),
      );
      for (const { op } of await reader.getOpsAfterSeq(cache?.lastAppliedOpSeq ?? 0)) {
        store.dispatch(convertOpToAction(op));
      }
    } finally {
      readerInjector.destroy();
    }
  };

  const dispatchBetweenFlushAndLock = (action: () => void): void => {
    const locks = TestBed.inject(LockService);
    const request = locks.request.bind(locks);
    let logRequests = 0;
    spyOn(locks, 'request').and.callFake(
      <T>(name: string, run: () => Promise<T>, timeoutMs?: number) => {
        if (name !== LOCK_NAMES.OPERATION_LOG || ++logRequests !== 2) {
          return request(name, run, timeoutMs);
        }
        // Queue the import first. The dispatch then captures synchronously, but
        // its real persistence effect has to wait behind that same lock.
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const requested = request(
          name,
          async () => {
            await gate;
            return run();
          },
          timeoutMs,
        );
        action();
        release();
        return requested;
      },
    );
  };

  const expectPreservedOldWorld = async (localTask: Task): Promise<void> => {
    expect((await liveTask(localTask.id))?.title)
      .withContext('live user task')
      .toBe(localTask.title);
    expect(await liveTask(importedTask.id))
      .withContext('live imported task')
      .toBeUndefined();
    const entries = await journal.getOpsAfterSeq(0);
    expect(entries.map(({ op }) => [op.opType, op.entityId]))
      .withContext('only the user task was committed')
      .toEqual([[OpType.Create, localTask.id]]);
    expect(await journal.loadStateCache())
      .withContext('no imported snapshot committed')
      .toBeNull();
    await replayDurableState();
    expect((await liveTask(localTask.id))?.title)
      .withContext('replayed user task')
      .toBe(localTask.title);
    expect(await liveTask(importedTask.id))
      .withContext('replayed imported task')
      .toBeUndefined();
  };

  beforeEach(async () => {
    initial = createValidAppData();
    importedTask = createValidTask('from-legacy');
    imported = addTaskToAppData(createValidAppData(), importedTask);
    adapters = [];
    onReplacementTransaction = undefined;
    const snapshot = async (): ReturnType<
      StateSnapshotService['getStateSnapshotAsync']
    > => {
      const state = await firstValueFrom(store);
      return { ...initial, task: state[TASK_FEATURE_NAME] };
    };
    TestBed.configureTestingModule({
      providers: [
        provideStore(
          {
            [TASK_FEATURE_NAME]: taskReducer,
            [PROJECT_FEATURE_NAME]: projectReducer,
            [TAG_FEATURE_NAME]: tagReducer,
            [plannerFeatureKey]: plannerReducer,
            [TIME_TRACKING_FEATURE_KEY]: timeTrackingReducer,
          },
          {
            initialState: appDataToRootState(initial),
            metaReducers: [
              operationCaptureMetaReducer,
              taskSharedCrudMetaReducer,
              taskSharedLifecycleMetaReducer,
            ],
          },
        ),
        provideEffects(OperationLogEffects, ArchiveOperationHandlerEffects),
        {
          provide: OP_LOG_DB_ADAPTER_FACTORY,
          useValue: () => {
            const adapter = new StartupImportDbAdapter(() =>
              onReplacementTransaction?.(),
            );
            adapters.push(adapter);
            return adapter;
          },
        },
        {
          provide: ImexViewService,
          useValue: { setDataImportInProgress: jasmine.createSpy() },
        },
        { provide: StateSnapshotService, useValue: { getStateSnapshotAsync: snapshot } },
        { provide: SnackService, useValue: { open: jasmine.createSpy() } },
        { provide: OperationLogCompactionService, useValue: {} },
        { provide: ImmediateUploadService, useValue: { trigger: jasmine.createSpy() } },
        {
          provide: SuperSyncStatusService,
          useValue: { updatePendingOpsStatus: jasmine.createSpy() },
        },
      ],
    });
    store = TestBed.inject<Store<{ [TASK_FEATURE_NAME]: TaskState }>>(Store);
    journal = TestBed.inject(OperationLogStoreService);
    flush = TestBed.inject(OperationWriteFlushService);
    service = TestBed.inject(BackupService);
    setOperationCaptureService(TestBed.inject(OperationCaptureService));
    await journal.init();
    await TestBed.inject(ClientIdService).getOrGenerateClientId();
  });

  afterEach(() => {
    clearDeferredActions();
    setIsApplyingRemoteOps(false);
    for (const adapter of adapters) adapter.close();
  });

  it('refuses legacy startup import when the user task is already durable', async () => {
    const localTask = createValidTask('already-written');
    addTask(localTask);
    await flush.flushPendingWrites();

    await expectAsync(importOnStartup()).toBeRejectedWithError(
      StartupRestoreNotEmptyError,
    );

    await expectPreservedOldWorld(localTask);
  });

  it('refuses legacy startup import and retains the task captured between flush and lock', async () => {
    const localTask = createValidTask('in-flush-lock-gap');
    dispatchBetweenFlushAndLock(() => {
      addTask(localTask);
    });

    await expectAsync(importOnStartup()).toBeRejectedWithError(
      StartupRestoreNotEmptyError,
    );
    await flush.flushPendingWrites();

    await expectPreservedOldWorld(localTask);
  });

  it('allows legacy startup import when the only pending operation creates an example', async () => {
    const example = createValidTask('pending-example');
    dispatchBetweenFlushAndLock(() => {
      addTask(example, true);
    });

    await importOnStartup();
    await flush.flushPendingWrites();

    expect(await liveTask(example.id)).toBeUndefined();
    expect(await liveTask(importedTask.id)).toBeDefined();
    const entries = await journal.getOpsAfterSeq(0);
    // Keep checking the persisted operation type used by older clients.
    expect(entries.map<string>(({ op }) => op.opType)).toEqual(['BACKUP_IMPORT']);
    await replayDurableState();
    expect(await liveTask(example.id)).toBeUndefined();
    expect(await liveTask(importedTask.id)).toBeDefined();
  });

  it('refuses legacy startup import and retains the task dispatched while saving the recovery point', async () => {
    const localTask = createValidTask('during-recovery-save');
    const save = journal.saveImportBackup.bind(journal);
    spyOn(journal, 'saveImportBackup').and.callFake((state, meta) => {
      const saving = save(state, meta);
      addTask(localTask);
      return saving;
    });

    await expectAsync(importOnStartup()).toBeRejectedWithError(
      StartupRestoreNotEmptyError,
    );
    await flush.flushPendingWrites();

    await expectPreservedOldWorld(localTask);
  });

  it('restores an intent overwritten by loadAllData and applies an effect time delta only once', async () => {
    const localTask = createValidTask('during-replacement');
    const date = '2026-12-04';
    const duration = 1000;
    onReplacementTransaction = () => {
      addTask(localTask);
    };

    // Model an action-based effect that ticks and flushes after the imported
    // task is live. Replaying its persisted delta again would double the time.
    const timeSync = TestBed.inject(TaskTimeSyncService);
    const effect = TestBed.inject(LOCAL_ACTIONS)
      .pipe(ofType(loadAllData), take(1))
      .subscribe(() => {
        store.dispatch(
          TimeTrackingActions.addTimeSpent({
            task: importedTask,
            date,
            duration,
            isFromTrackingReminder: false,
          }),
        );
        timeSync.accumulate(importedTask.id, duration, date);
        timeSync.flush();
      });

    try {
      await importOnStartup();
    } finally {
      effect.unsubscribe();
    }

    expect((await liveTask(localTask.id))?.title)
      .withContext('live task after replacement')
      .toBe(localTask.title);
    expect((await liveTask(importedTask.id))?.timeSpentOnDay[date])
      .withContext('live post-load effect duration')
      .toBe(duration);
    await flush.flushPendingWrites();
    const entries = await journal.getOpsAfterSeq(0);
    expect(entries.map(({ op }) => op.actionType)).toEqual([
      ActionType.LOAD_ALL_DATA,
      ActionType.TASK_SHARED_ADD,
      ActionType.TIME_TRACKING_SYNC_TIME_SPENT,
    ]);
    const committedClientId =
      await TestBed.inject(ClientIdService).loadCommittedClientId();
    expect(committedClientId).not.toBeNull();
    entries.forEach(({ op }) => {
      expect(committedClientId).toBe(op.clientId);
    });
    await replayDurableState();
    expect((await liveTask(localTask.id))?.title)
      .withContext('replayed task after replacement')
      .toBe(localTask.title);
    expect((await liveTask(importedTask.id))?.timeSpentOnDay[date])
      .withContext('replayed post-load effect duration')
      .toBe(duration);
  });

  it('restores the archive write that preceded its action when the import replaced both stores', async () => {
    const task = {
      ...createValidTask('archive-in-flight', { isDone: true }),
      subTasks: [],
    };
    addTask(task, true);
    await flush.flushPendingWrites();
    imported = addTaskToAppData(imported, task);

    // TaskService persists the archive before dispatching moveToArchive.
    // Arrange that committed half, then deliver its action inside replacement.
    const archive = TestBed.inject(ArchiveDbAdapter);
    await archive.saveArchiveOld({
      ...initial.archiveOld,
      lastTimeTrackingFlush: Date.now(),
    });
    await TestBed.inject(ArchiveService).moveTasksToArchiveAndFlushArchiveIfDue([task]);
    expect((await archive.loadArchiveYoung())?.task.ids).toEqual([task.id]);
    onReplacementTransaction = () => {
      store.dispatch(TaskSharedActions.moveToArchive({ tasks: [task] }));
    };

    await importOnStartup();
    await flush.flushPendingWrites();

    expect(await liveTask(task.id))
      .withContext('live task moved out of the active list')
      .toBeUndefined();
    expect((await archive.loadArchiveYoung())?.task.ids)
      .withContext('exactly one committed archived task')
      .toEqual([task.id]);
    expect((await journal.getOpsAfterSeq(0)).map(({ op }) => op.actionType)).toEqual([
      ActionType.LOAD_ALL_DATA,
      ActionType.TASK_SHARED_MOVE_TO_ARCHIVE,
    ]);
    await replayDurableState();
    expect(await liveTask(task.id))
      .withContext('replayed task remains outside the active list')
      .toBeUndefined();
  });
});
