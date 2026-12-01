import { TestBed } from '@angular/core/testing';
import { provideStore, Store, type Action, type ActionReducer } from '@ngrx/store';
import { applyRemoteOperations } from '@sp/sync-core';
import { deleteDB, openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { firstValueFrom } from 'rxjs';
import { ArchiveDbAdapter } from '../../../core/persistence/archive-db-adapter.service';
import { SnackService } from '../../../core/snack/snack.service';
import type { ArchiveModel } from '../../../features/archive/archive.model';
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

export const parentId = 'archived-parent';
export const childId = 'archived-child';
const acceptedAtUtc = Date.UTC(2026, 6, 23);
const restoreOrigin = { clientId: 'restore-client', opId: 'restore-operation' };
const archiveParts = [STORE_NAMES.ARCHIVE_YOUNG, STORE_NAMES.ARCHIVE_OLD] as const;
export type ArchivePart = (typeof archiveParts)[number];

export const archive = (...tasks: Task[]): ArchiveModel => ({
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

interface ArchiveTransactionHooks {
  beforeWrite?: (parts: ArchivePart[], db: IDBDatabase) => void;
  afterOpen?: (parts: ArchivePart[], tx: IDBTransaction) => void;
}

interface AcceptedRestore {
  operation: Operation;
  young: ArchiveModel;
  old: ArchiveModel;
}

interface RestoreReplayFixture {
  archiveDb: ArchiveDbAdapter;
  applier: OperationApplierService;
  store: Store<RootState>;
  hooks: ArchiveTransactionHooks;
  parent: Task;
  child: Task;
  startSession: (initialState: RootState) => void;
  endSession: () => void;
  restoreOperation: (payload: MultiEntityPayload['actionPayload']) => Operation;
  replayRestore: (operation: Operation) => Promise<TaskArchive>;
  expectRestoredTree: (active: TaskArchive) => void;
  expectEmptyArchives: () => Promise<void>;
  seedAcceptedRestore: () => Promise<AcceptedRestore>;
  withDatabase: <T>(
    use: (db: IDBPDatabase<RestoreCheckpointDb>) => Promise<T>,
  ) => Promise<T>;
  readDurableRestore: (opId: string) => Promise<DurableRestore>;
  observeDispatch: (target: {
    dispatch(action: Action): void;
  }) => jasmine.Spy<(action: Action) => void>;
  stopAtCheckpoint: (operation: Operation) => Promise<number>;
  receive: (
    operation: Operation,
    afterCheckpoint?: () => void,
  ) => ReturnType<typeof applyRemoteOperations<Operation>>;
}

export const useRestoreReplayFixture = (): RestoreReplayFixture => {
  let archiveDb: ArchiveDbAdapter;
  let applier: OperationApplierService;
  let store: Store<RootState>;
  let databaseName: string;
  let connections: Set<IDBDatabase>;
  const hooks: ArchiveTransactionHooks = {};

  beforeEach(() => {
    databaseName = `${DB_NAME}-restore-replay-${crypto.randomUUID()}`;
    connections = new Set();
    delete hooks.beforeWrite;
    delete hooks.afterOpen;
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
              const parts = archiveParts.filter((part) => names.includes(part));
              if (mode === 'readwrite' && parts.length) hooks.beforeWrite?.(parts, db);
              const tx = transaction(names, mode, options);
              if (mode === 'readwrite' && parts.length) hooks.afterOpen?.(parts, tx);
              return tx;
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

  const seedAcceptedRestore = async (): Promise<AcceptedRestore> => {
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

  const withDatabase = async <T>(
    use: (db: IDBPDatabase<RestoreCheckpointDb>) => Promise<T>,
  ): Promise<T> => {
    const db = await openDB<RestoreCheckpointDb>(databaseName);
    try {
      return await use(db);
    } finally {
      db.close();
    }
  };

  const readDurableRestore = (opId: string): Promise<DurableRestore> =>
    withDatabase(async (db) => {
      const [row, young, old, metaKeys] = await Promise.all([
        db.getFromIndex(STORE_NAMES.OPS, OPS_INDEXES.BY_ID, opId),
        db.get(STORE_NAMES.ARCHIVE_YOUNG, SINGLETON_KEY),
        db.get(STORE_NAMES.ARCHIVE_OLD, SINGLETON_KEY),
        db.getAllKeys(STORE_NAMES.META),
      ]);
      return { entry: row && decodeStoredEntry(row), young, old, metaKeys };
    });

  const observeDispatch = (target: {
    dispatch(action: Action): void;
  }): jasmine.Spy<(action: Action) => void> =>
    spyOn(target, 'dispatch').and.callThrough();

  const receive: RestoreReplayFixture['receive'] = (operation, afterCheckpoint) =>
    applyRemoteOperations({
      ops: [operation],
      store: TestBed.inject(OperationLogStoreService),
      applier: {
        applyOperations: (ops, options) =>
          applier.applyOperations(ops, {
            skipDeferredLocalActions: true,
            onReducersCommitted: async (committed, failures) => {
              await options.onReducersCommitted(committed, failures);
              afterCheckpoint?.();
            },
          }),
      },
    });

  const stopAtCheckpoint = async (operation: Operation): Promise<number> => {
    const interruption = new Error(
      'test interruption after the durable reducer checkpoint',
    );
    await expectAsync(
      receive(operation, () => {
        throw interruption;
      }),
    ).toBeRejectedWith(interruption);

    const { entry } = await readDurableRestore(operation.id);
    if (!entry || entry.applicationStatus !== 'archive_pending') {
      throw new Error('Expected the incoming operation to have reached archive_pending');
    }
    expect(entry.op).toEqual(operation);
    return entry.seq;
  };

  return {
    get archiveDb() {
      return archiveDb;
    },
    get applier() {
      return applier;
    },
    get store() {
      return store;
    },
    hooks,
    parent,
    child,
    startSession,
    endSession,
    restoreOperation,
    replayRestore,
    expectRestoredTree,
    expectEmptyArchives,
    seedAcceptedRestore,
    withDatabase,
    readDurableRestore,
    observeDispatch,
    stopAtCheckpoint,
    receive,
  };
};
