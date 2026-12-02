import { TestBed } from '@angular/core/testing';
import { provideStore, Store } from '@ngrx/store';
import { deleteDB } from 'idb';
import { ArchiveDbAdapter } from '../../../core/persistence/archive-db-adapter.service';
import { LOCK_NAMES } from '../../../op-log/core/operation-log.const';
import { DB_NAME, STORE_NAMES } from '../../../op-log/persistence/db-keys.const';
import { LockService } from '../../../op-log/sync/lock.service';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { allDataWasLoaded } from '../../../root-store/meta/all-data-was-loaded.actions';
import type { ArchiveModel } from '../../archive/archive.model';
import { TASK_FEATURE_NAME, taskReducer } from '../store/task.reducer';
import { DEFAULT_TASK, type Task } from '../task.model';
import { WeeklyTaskService } from './weekly-task.service';

const parentId = 'parent';
const childId = 'child';

const archivedTask = (
  id: string,
  fields: Pick<Task, 'doneOn' | 'parentId' | 'subTaskIds'>,
): Task => ({
  ...DEFAULT_TASK,
  ...fields,
  id,
  title: id,
  projectId: 'project',
  created: Date.parse('2026-10-01T12:00:00Z'),
  isDone: true,
});

const archive = (task: Task): ArchiveModel => ({
  task: { ids: [task.id], entities: { [task.id]: task } },
  timeTracking: { project: {}, tag: {} },
  lastTimeTrackingFlush: 0,
});

describe('WeeklyTaskService archive overview', () => {
  let dbName: string;
  let connections: Set<IDBDatabase>;
  let oldReadable: boolean;
  let service: WeeklyTaskService;

  beforeEach(async () => {
    dbName = `${DB_NAME}-weekly-overview-timeout-${crypto.randomUUID()}`;
    connections = new Set();
    oldReadable = true;
    const open = indexedDB.open.bind(indexedDB);
    spyOn(indexedDB, 'open').and.callFake((name, version) => {
      if (name !== DB_NAME) throw new Error(`Unexpected database: ${name}`);
      const request = open(dbName, version);
      request.addEventListener('success', () => {
        const db = request.result;
        connections.add(db);
        const transaction = db.transaction.bind(db);
        spyOn(db, 'transaction').and.callFake(
          (
            stores: string | Iterable<string>,
            mode?: IDBTransactionMode,
            options?: IDBTransactionOptions,
          ) => {
            const names = typeof stores === 'string' ? [stores] : [...stores];
            if (
              !oldReadable &&
              mode !== 'readwrite' &&
              names.includes(STORE_NAMES.ARCHIVE_OLD)
            ) {
              throw new DOMException('Synthetic archive read failure', 'UnknownError');
            }
            return transaction(names, mode, options);
          },
        );
      });
      return request;
    });

    TestBed.configureTestingModule({
      providers: [provideStore({ [TASK_FEATURE_NAME]: taskReducer })],
    });
    TestBed.inject(Store).dispatch(allDataWasLoaded());
    const archiveDb = TestBed.inject(ArchiveDbAdapter);
    service = TestBed.inject(WeeklyTaskService);
    await archiveDb.saveArchiveYoung(
      archive(
        archivedTask(parentId, {
          doneOn: Date.parse('2026-11-25T12:00:00Z'),
          subTaskIds: [childId],
        }),
      ),
    );
    await archiveDb.saveArchiveOld(
      archive(
        archivedTask(childId, {
          doneOn: Date.parse('2026-11-01T12:00:00Z'),
          parentId,
          subTaskIds: [],
        }),
      ),
    );
  });

  afterEach(async () => {
    for (const connection of connections) connection.close();
    await deleteDB(dbName);
  });

  const cases = [
    { label: 'the readable young archive', oldReadable: false, ids: [parentId] },
    { label: 'both readable archive parts', oldReadable: true, ids: [parentId, childId] },
  ];

  for (const { label, oldReadable: canReadOld, ids } of cases) {
    it(`keeps ${label} when restore preview times out`, async () => {
      oldReadable = canReadOld;

      const locks = TestBed.inject(LockService);
      const request = locks.request.bind(locks);
      const overview = await request(LOCK_NAMES.TASK_ARCHIVE, () => {
        // Keep the real lock and its timeout path, with a shorter test wait.
        spyOn(locks, 'request').and.callFake(
          <T>(name: string, callback: () => Promise<T>, timeout?: number) =>
            request(
              name,
              callback,
              timeout ?? (name === LOCK_NAMES.TASK_ARCHIVE ? 50 : undefined),
            ),
        );
        return service.readOverview({ restoreTaskId: parentId });
      });

      expect(overview.restorePreview).toEqual({ ok: false, error: 'incompleteSnapshot' });
      expect(overview.completeness).toEqual({
        active: true,
        young: true,
        old: canReadOld,
      });
      expect(overview.rows.map(({ taskId, source }) => ({ taskId, source }))).toEqual(
        jasmine.arrayWithExactContents(
          ids.map((taskId) => ({ taskId, source: 'archive' })),
        ),
      );
    });
  }

  it('previews the restore tree when both archive parts can be read under the lock', async () => {
    const monotonicStart = performance.now();
    const wallStart = Date.parse('2026-12-02T12:00:00Z');
    spyOn(Date, 'now').and.callFake(
      () => wallStart + Math.floor(performance.now() - monotonicStart),
    );
    const clock = TestBed.inject(ServerClock);
    const started = clock.startMeasurement();
    clock.observe(Date.now(), started);

    const overview = await service.readOverview({ restoreTaskId: parentId });

    expect(overview.completeness).toEqual({ active: true, young: true, old: true });
    expect(overview.restorePreview).toEqual(
      jasmine.objectContaining({
        ok: true,
        value: jasmine.objectContaining({
          rootId: parentId,
          participantIds: jasmine.arrayWithExactContents([parentId, childId]),
          participants: jasmine.arrayWithExactContents([
            jasmine.objectContaining({
              taskId: parentId,
              parentId: null,
              active: 'set',
              young: 'remove',
              old: 'keep',
            }),
            jasmine.objectContaining({
              taskId: childId,
              parentId,
              active: 'set',
              young: 'keep',
              old: 'remove',
            }),
          ]),
        }),
      }),
    );
  });
});
