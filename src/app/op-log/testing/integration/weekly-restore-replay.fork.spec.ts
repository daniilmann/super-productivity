import { TestBed } from '@angular/core/testing';
import { provideStore, Store, type Action, type ActionReducer } from '@ngrx/store';
import { applyRemoteOperations } from '@sp/sync-core';
import { deleteDB, openDB, type DBSchema } from 'idb';
import { firstValueFrom } from 'rxjs';
import { ArchiveDbAdapter } from '../../../core/persistence/archive-db-adapter.service';
import { SnackService } from '../../../core/snack/snack.service';
import type { ArchiveModel } from '../../../features/archive/archive.model';
import { remoteArchiveDataApplied } from '../../../features/archive/store/archive.actions';
import { TaskArchiveService } from '../../../features/archive/task-archive.service';
import {
  TASK_FEATURE_NAME,
  taskReducer,
} from '../../../features/tasks/store/task.reducer';
import type { Task, TaskArchive } from '../../../features/tasks/task.model';
import { planRestore } from '../../../features/tasks/weekly-planning/weekly-restore-plan';
import { taskSharedLifecycleMetaReducer } from '../../../root-store/meta/task-shared-meta-reducers/task-shared-lifecycle.reducer';
import {
  createBaseState,
  createMockTask,
} from '../../../root-store/meta/task-shared-meta-reducers/test-utils';
import type { RootState } from '../../../root-store/root-state';
import { bulkOperationsMetaReducer } from '../../apply/bulk-hydration.meta-reducer';
import { HydrationStateService } from '../../apply/hydration-state.service';
import { OperationApplierService } from '../../apply/operation-applier.service';
import { convertOpToAction } from '../../apply/operation-converter.util';
import { StateSnapshotService } from '../../backup/state-snapshot.service';
import { OperationLogEffects } from '../../capture/operation-log.effects';
import {
  ActionType,
  OpType,
  type MultiEntityPayload,
  type Operation,
  type OperationLogEntry,
} from '../../core/operation.types';
import { ArchiveMigrationService } from '../../persistence/archive-migration.service';
import {
  DB_NAME,
  OPS_INDEXES,
  SINGLETON_KEY,
  STORE_NAMES,
  type ArchiveStoreEntry,
} from '../../persistence/db-keys.const';
import { OperationLogCompactionService } from '../../persistence/operation-log-compaction.service';
import { OperationLogHydratorService } from '../../persistence/operation-log-hydrator.service';
import { OperationLogMigrationService } from '../../persistence/operation-log-migration.service';
import { OperationLogRecoveryService } from '../../persistence/operation-log-recovery.service';
import { OperationLogSnapshotService } from '../../persistence/operation-log-snapshot.service';
import {
  decodeStoredEntry,
  type StoredOperationLogEntry,
} from '../../persistence/operation-log-store-rows';
import { OperationLogStoreService } from '../../persistence/operation-log-store.service';
import { CURRENT_SCHEMA_VERSION } from '../../persistence/schema-migration.service';
import { SyncHydrationService } from '../../persistence/sync-hydration.service';
import { CLIENT_ID_PROVIDER } from '../../util/client-id.provider';
import { ValidateStateService } from '../../validation/validate-state.service';

const parentId = 'archived-parent';
const childId = 'archived-child';
const acceptedAtUtc = Date.UTC(2026, 6, 23);
const restoreOrigin = { clientId: 'restore-client', opId: 'restore-operation' };
const archiveParts = [STORE_NAMES.ARCHIVE_YOUNG, STORE_NAMES.ARCHIVE_OLD] as const;
type ArchivePart = (typeof archiveParts)[number];

const archive = (...tasks: Task[]): ArchiveModel => ({
  task: {
    ids: tasks.map(({ id }) => id),
    entities: Object.fromEntries(tasks.map((task) => [task.id, task])),
  },
  timeTracking: { project: {}, tag: {} },
  lastTimeTrackingFlush: 0,
});

const rootReducer: ActionReducer<RootState> = (state = createBaseState(), action) => ({
  ...state,
  [TASK_FEATURE_NAME]: taskReducer(state[TASK_FEATURE_NAME], action),
});
const reducer = bulkOperationsMetaReducer(
  taskSharedLifecycleMetaReducer(rootReducer) as ActionReducer<RootState>,
);

interface RestoreCheckpointDb extends DBSchema {
  [STORE_NAMES.OPS]: {
    key: number;
    value: StoredOperationLogEntry;
    indexes: { [OPS_INDEXES.BY_ID]: string };
  };
  [STORE_NAMES.ARCHIVE_YOUNG]: { key: string; value: ArchiveStoreEntry };
  [STORE_NAMES.ARCHIVE_OLD]: { key: string; value: ArchiveStoreEntry };
  [STORE_NAMES.META]: { key: IDBValidKey; value: unknown };
}

interface DurableRestore {
  entry: OperationLogEntry | undefined;
  young: ArchiveStoreEntry | undefined;
  old: ArchiveStoreEntry | undefined;
  metaKeys: IDBValidKey[];
}

describe('restore replay across both archives', () => {
  let archiveDb: ArchiveDbAdapter;
  let applier: OperationApplierService;
  let store: Store<RootState>;
  let databaseName: string;
  let connections: Set<IDBDatabase>;
  let onArchiveWrite: ((parts: ArchivePart[]) => void) | undefined;

  beforeEach(() => {
    databaseName = `${DB_NAME}-restore-replay-${crypto.randomUUID()}`;
    connections = new Set();
    onArchiveWrite = undefined;
    const open = indexedDB.open.bind(indexedDB);
    spyOn(indexedDB, 'open').and.callFake((name, version) => {
      const request = open(name === DB_NAME ? databaseName : name, version);
      if (name === DB_NAME) {
        request.addEventListener('success', () => {
          const db = request.result;
          connections.add(db);
          const transaction = db.transaction.bind(db);
          spyOn(db, 'transaction').and.callFake(
            (
              stores: string | Iterable<string>,
              mode?: IDBTransactionMode,
              options?: IDBTransactionOptions,
            ): IDBTransaction => {
              const names = typeof stores === 'string' ? [stores] : [...stores];
              if (mode === 'readwrite' && onArchiveWrite) {
                onArchiveWrite(archiveParts.filter((part) => names.includes(part)));
              }
              return transaction(names, mode, options);
            },
          );
        });
      }
      return request;
    });
    startSession(createBaseState());
  });

  const startSession = (initialState: RootState): void => {
    TestBed.configureTestingModule({
      providers: [
        provideStore<RootState>(undefined, {
          initialState,
          reducerFactory: () => reducer,
        }),
        {
          provide: CLIENT_ID_PROVIDER,
          useValue: { loadClientId: () => Promise.resolve('local-client') },
        },
        // As in the failed-op boot fixture, unrelated startup services are inert.
        // The real hydrator only uses the op log, applier and deferred drain here.
        { provide: OperationLogMigrationService, useValue: {} },
        { provide: OperationLogSnapshotService, useValue: {} },
        { provide: OperationLogCompactionService, useValue: {} },
        { provide: OperationLogRecoveryService, useValue: {} },
        { provide: SyncHydrationService, useValue: {} },
        { provide: ArchiveMigrationService, useValue: {} },
        { provide: StateSnapshotService, useValue: {} },
        { provide: SnackService, useValue: {} },
        { provide: ValidateStateService, useValue: {} },
        {
          provide: OperationLogEffects,
          useValue: { processDeferredActions: () => Promise.resolve() },
        },
      ],
    });
    store = TestBed.inject<Store<RootState>>(Store);
    archiveDb = TestBed.inject(ArchiveDbAdapter);
    applier = TestBed.inject(OperationApplierService);
  };

  const endSession = (): void => {
    TestBed.inject(HydrationStateService).clearPostSyncCooldown();
    TestBed.resetTestingModule();
    for (const connection of connections) connection.close();
    connections.clear();
  };

  afterEach(async () => {
    endSession();
    await deleteDB(databaseName);
  });

  const restoreOperation = (
    actionPayload: MultiEntityPayload['actionPayload'],
  ): Operation => {
    const payload: MultiEntityPayload = { actionPayload, entityChanges: [] };
    const operation: Operation = {
      id: restoreOrigin.opId,
      actionType: ActionType.TASK_SHARED_RESTORE,
      opType: OpType.Update,
      entityType: 'TASK',
      entityId: parentId,
      entityIds: [parentId],
      payload,
      clientId: restoreOrigin.clientId,
      vectorClock: { [restoreOrigin.clientId]: 1 },
      timestamp: acceptedAtUtc,
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
    const action = convertOpToAction(operation);
    expect(action).toEqual(jasmine.objectContaining(actionPayload));
    return operation;
  };

  const replayRestore = async (operation: Operation): Promise<TaskArchive> => {
    const { appliedOps } = await applier.applyOperations([operation], {
      skipDeferredLocalActions: true,
    });
    expect(appliedOps).toEqual([operation]);
    return (await firstValueFrom(store))[TASK_FEATURE_NAME];
  };

  const expectRestoredTree = (active: TaskArchive): void => {
    expect(active.ids).toEqual(jasmine.arrayWithExactContents([parentId, childId]));
    expect(active.entities[parentId]?.subTaskIds).toEqual([childId]);
    expect(active.entities[childId]?.parentId).toBe(parentId);
  };

  const expectEmptyArchives = async (): Promise<void> => {
    const young = await archiveDb.loadArchiveYoung();
    const old = await archiveDb.loadArchiveOld();
    const empty = { ids: [], entities: [] };
    const placement = (tasks: TaskArchive | undefined): object | undefined =>
      tasks && { ids: tasks.ids, entities: Object.keys(tasks.entities) };
    expect(placement(young?.task)).withContext('young archive').toEqual(empty);
    expect(placement(old?.task)).withContext('old archive').toEqual(empty);
  };

  const child = createMockTask({ id: childId, parentId, isDone: true });
  const parent = createMockTask({ id: parentId, subTaskIds: [childId], isDone: true });

  const seedAcceptedRestore = async (): Promise<{
    operation: Operation;
    young: ArchiveModel;
    old: ArchiveModel;
  }> => {
    const priorOrigin = { clientId: 'archive-client', opId: 'archive-operation' };
    const weeklyParent: Task = {
      ...parent,
      weeklyPlanning: {
        format: 1,
        revision: {
          rank: { m: 1, idM: priorOrigin, a: 0, idA: null },
          origin: priorOrigin,
          acceptedAtUtc: acceptedAtUtc - 1,
          cutoff: 'none',
        },
      },
    };
    const young = archive(weeklyParent, child);
    const old = archive(structuredClone(child));
    await archiveDb.saveArchiveYoung(young);
    await archiveDb.saveArchiveOld(old);

    const accepted = planRestore(
      parentId,
      (await firstValueFrom(store))[TASK_FEATURE_NAME],
      young.task,
      old.task,
      {
        nowUtc: acceptedAtUtc,
        interval: { lowerUtc: acceptedAtUtc, upperUtc: acceptedAtUtc },
      },
      restoreOrigin,
    );
    if (!accepted.ok) throw new Error(`Fixture restore was rejected: ${accepted.error}`);

    return {
      operation: restoreOperation({
        task: weeklyParent,
        subTasks: [child],
        weeklyOutcome: accepted.value,
      }),
      young,
      old,
    };
  };

  it('removes both copies of a child when replaying an accepted weekly restore', async () => {
    const { operation } = await seedAcceptedRestore();
    const active = await replayRestore(operation);
    expectRestoredTree(active);
    await expectEmptyArchives();
  });

  it('removes an ordinary restore tree split across the two archives', async () => {
    await archiveDb.saveArchiveYoung(archive(parent));
    await archiveDb.saveArchiveOld(archive(child));

    const active = await replayRestore(
      restoreOperation({ task: parent, subTasks: [child] }),
    );

    expectRestoredTree(active);
    await expectEmptyArchives();
  });

  const readDurableRestore = async (opId: string): Promise<DurableRestore> => {
    const db = await openDB<RestoreCheckpointDb>(databaseName);
    try {
      const [row, young, old, metaKeys] = await Promise.all([
        db.getFromIndex(STORE_NAMES.OPS, OPS_INDEXES.BY_ID, opId),
        db.get(STORE_NAMES.ARCHIVE_YOUNG, SINGLETON_KEY),
        db.get(STORE_NAMES.ARCHIVE_OLD, SINGLETON_KEY),
        db.getAllKeys(STORE_NAMES.META),
      ]);
      return { entry: row && decodeStoredEntry(row), young, old, metaKeys };
    } finally {
      db.close();
    }
  };

  const scenarios = [
    { name: 'before the first archive write', committedYoung: false },
    { name: 'after the young commit and before the old write', committedYoung: true },
  ];

  const observeDispatch = (target: {
    dispatch(action: Action): void;
  }): jasmine.Spy<(action: Action) => void> =>
    spyOn(target, 'dispatch').and.callThrough();

  for (const { name, committedYoung } of scenarios) {
    it(`resumes an archive-pending weekly restore in a fresh store ${name}`, async () => {
      const { operation, young, old } = await seedAcceptedRestore();
      const log = TestBed.inject(OperationLogStoreService);
      await log.init();
      const before = await readDurableRestore(operation.id);
      const crash = new Error('test interruption before remote apply finalization');
      const writes: ArchivePart[] = [];
      let interruptOldWrite = committedYoung;
      let reachedOldWrite = false;
      onArchiveWrite = (parts) => {
        if (interruptOldWrite && parts.includes(STORE_NAMES.ARCHIVE_OLD)) {
          reachedOldWrite = true;
          throw crash;
        }
        writes.push(...parts);
      };

      const originalDispatch = observeDispatch(store);
      const receive = applyRemoteOperations({
        ops: [operation],
        store: log,
        applier: {
          applyOperations: async (ops, options) => {
            const result = await applier.applyOperations(ops, {
              skipDeferredLocalActions: true,
              onReducersCommitted: async (committed, failures) => {
                await options.onReducersCommitted(committed, failures);
                if (!committedYoung) throw crash;
              },
            });
            // Model a lost process before the caller can record the archive error.
            if (reachedOldWrite && result.failedOp?.op.id === operation.id) throw crash;
            return result;
          },
        },
      });
      await expectAsync(receive).toBeRejectedWith(crash);
      expect(reachedOldWrite).toBe(committedYoung);

      const stopped = await readDurableRestore(operation.id);
      expect(before.entry).toBeUndefined();
      expect(stopped.entry?.op).toEqual(operation);
      expect(stopped.entry?.applicationStatus).toBe('archive_pending');
      expect(stopped.entry?.reducerRejectedAt).toBeUndefined();
      // The sync completion gate still sees this exact op as outstanding.
      expect((await log.getFailedRemoteOps()).map(({ op }) => op.id)).toEqual([
        operation.id,
      ]);
      expect(originalDispatch).not.toHaveBeenCalledWith(remoteArchiveDataApplied());
      expect(writes).toEqual(committedYoung ? [STORE_NAMES.ARCHIVE_YOUNG] : []);
      expect(stopped.young?.data).toEqual(committedYoung ? archive() : young);
      expect(before.old?.data).toEqual(old);
      expect(stopped.old).toEqual(before.old);

      // Give the new Store the already committed active state. Snapshot selection
      // and hydration replay are separate from this archive-only retry probe.
      const activeAtCheckpoint = structuredClone(await firstValueFrom(store));
      expectRestoredTree(activeAtCheckpoint[TASK_FEATURE_NAME]);
      const originalStore = store;
      const originalApplier = applier;
      endSession();
      startSession(activeAtCheckpoint);
      expect(store).not.toBe(originalStore);
      expect(applier).not.toBe(originalApplier);

      interruptOldWrite = false;
      writes.length = 0;
      const dispatch = observeDispatch(store);
      const readProjection = spyOn(
        TestBed.inject(TaskArchiveService),
        'readRestoreArchives',
      ).and.callThrough();
      const retry = spyOn(applier, 'applyOperations').and.callThrough();
      await TestBed.inject(OperationLogHydratorService).retryFailedRemoteOps();

      expect(retry).toHaveBeenCalledOnceWith([operation], {
        skipReducerDispatch: true,
        skipDeferredLocalActions: true,
      });
      expect(
        dispatch.calls
          .allArgs()
          .filter(([action]) => action.type !== remoteArchiveDataApplied.type),
      ).toEqual([]);
      expect(readProjection)
        .withContext('no new projection for restore planning or classification')
        .not.toHaveBeenCalled();
      expect((await firstValueFrom(store))[TASK_FEATURE_NAME]).toEqual(
        activeAtCheckpoint[TASK_FEATURE_NAME],
      );

      const result = retry.calls.any()
        ? await retry.calls.mostRecent().returnValue
        : undefined;
      const finished = await readDurableRestore(operation.id);
      const reason = result?.failedOp?.error.name ?? 'none';
      const detail = `retry error=${reason}; new checkpoint meta keys=${JSON.stringify(
        stopped.metaKeys.filter((key) => !before.metaKeys.includes(key)),
      )}`;
      expect(finished.entry?.op).toEqual(operation);
      expect(finished.entry?.seq).toBe(stopped.entry?.seq);
      expect(finished.entry?.applicationStatus).withContext(detail).toBe('applied');
      expect(finished.young?.data).toEqual(archive());
      expect(finished.old?.data).withContext(detail).toEqual(archive());
      expect(writes).toEqual(
        committedYoung
          ? [STORE_NAMES.ARCHIVE_OLD]
          : [STORE_NAMES.ARCHIVE_YOUNG, STORE_NAMES.ARCHIVE_OLD],
      );
    });
  }
});
