import { TestBed } from '@angular/core/testing';
import type { ActionReducer } from '@ngrx/store';
import { deleteDB } from 'idb';
import { ArchiveDbAdapter } from '../../../core/persistence/archive-db-adapter.service';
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
import { ArchiveOperationHandler } from '../../apply/archive-operation-handler.service';
import { convertOpToAction } from '../../apply/operation-converter.util';
import {
  ActionType,
  OpType,
  type MultiEntityPayload,
  type Operation,
} from '../../core/operation.types';
import { DB_NAME } from '../../persistence/db-keys.const';
import { CURRENT_SCHEMA_VERSION } from '../../persistence/schema-migration.service';

const parentId = 'archived-parent';
const childId = 'archived-child';
const acceptedAtUtc = Date.UTC(2026, 6, 23);
const restoreOrigin = { clientId: 'restore-client', opId: 'restore-operation' };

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
const reducer = taskSharedLifecycleMetaReducer(rootReducer) as ActionReducer<RootState>;

describe('restore replay across both archives', () => {
  let archiveDb: ArchiveDbAdapter;
  let archiveHandler: ArchiveOperationHandler;
  let databaseName: string;

  beforeEach(() => {
    databaseName = `${DB_NAME}-restore-replay-${crypto.randomUUID()}`;
    const open = indexedDB.open.bind(indexedDB);
    spyOn(indexedDB, 'open').and.callFake((name, version) =>
      open(name === DB_NAME ? databaseName : name, version),
    );
    archiveDb = TestBed.inject(ArchiveDbAdapter);
    archiveHandler = TestBed.inject(ArchiveOperationHandler);
  });

  afterEach(async () => {
    await deleteDB(databaseName);
  });

  const replayRestore = async (
    state: RootState,
    actionPayload: MultiEntityPayload['actionPayload'],
  ): Promise<TaskArchive> => {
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
    const restored = reducer(state, action);
    await archiveHandler.handleOperation(convertOpToAction(operation));
    return restored[TASK_FEATURE_NAME];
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

  it('removes both copies of a child when replaying an accepted weekly restore', async () => {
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
    const state = createBaseState();
    const young = archive(weeklyParent, child);
    const old = archive(structuredClone(child));
    await archiveDb.saveArchiveYoung(young);
    await archiveDb.saveArchiveOld(old);

    const accepted = planRestore(
      parentId,
      state[TASK_FEATURE_NAME],
      young.task,
      old.task,
      {
        nowUtc: acceptedAtUtc,
        interval: { lowerUtc: acceptedAtUtc, upperUtc: acceptedAtUtc },
      },
      restoreOrigin,
    );
    if (!accepted.ok) throw new Error(`Fixture restore was rejected: ${accepted.error}`);

    const active = await replayRestore(state, {
      task: weeklyParent,
      subTasks: [child],
      weeklyOutcome: accepted.value,
    });

    expectRestoredTree(active);
    await expectEmptyArchives();
  });

  it('removes an ordinary restore tree split across the two archives', async () => {
    await archiveDb.saveArchiveYoung(archive(parent));
    await archiveDb.saveArchiveOld(archive(child));

    const active = await replayRestore(createBaseState(), {
      task: parent,
      subTasks: [child],
    });

    expectRestoredTree(active);
    await expectEmptyArchives();
  });
});
