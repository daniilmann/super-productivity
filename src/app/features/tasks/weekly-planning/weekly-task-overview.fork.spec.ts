import { TestBed } from '@angular/core/testing';
import { provideStore, Store } from '@ngrx/store';
import { deleteDB } from 'idb';
import { firstValueFrom } from 'rxjs';
import { ArchiveDbAdapter } from '../../../core/persistence/archive-db-adapter.service';
import { DB_NAME, STORE_NAMES } from '../../../op-log/persistence/db-keys.const';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { allDataWasLoaded } from '../../../root-store/meta/all-data-was-loaded.actions';
import type { ArchiveModel } from '../../archive/archive.model';
import { taskAdapter } from '../store/task.adapter';
import { initialTaskState, TASK_FEATURE_NAME, taskReducer } from '../store/task.reducer';
import { selectTaskFeatureState } from '../store/task.selectors';
import { DEFAULT_TASK, type Task, type TaskPriority } from '../task.model';
import type { WeekBounds } from './week-calendar';
import type { WeeklyResult, WeeklyState } from './weekly-task-state';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { WeeklyTaskService } from './weekly-task.service';

interface OverviewRow {
  taskId: string;
  source: 'active' | 'archive';
  state: WeeklyState;
  deadlineDay?: string | null;
  deadlineWithTime?: number | null;
  priority?: TaskPriority | null;
  lastReturn?: { endDate: string; assignmentId: string; reason?: string } | null;
}

// The functional projection used by this spec, before the host wire DTO exists.
interface Overview {
  rows: readonly OverviewRow[];
  completeness: Record<'active' | 'young' | 'old', boolean>;
  week: WeekBounds;
  restorePreview?: WeeklyResult<{ participantIds: readonly string[] }>;
}

type OverviewService = Omit<WeeklyTaskService, 'readOverview'> & {
  readOverview?: (query?: { restoreTaskId: string }) => Promise<Overview>;
};

const row = ({ rows }: Overview, id: string): OverviewRow => {
  const match = rows.find(({ taskId }) => taskId === id);
  if (!match) throw new Error(`Expected an overview row for ${id}`);
  return match;
};

const week: WeekBounds = {
  startUtc: Date.parse('2026-12-27T21:00:00Z'),
  endUtc: Date.parse('2027-01-03T21:00:00Z'),
  endDate: '2027-01-04',
  zone: 'Europe/Moscow',
};
const followingWeek: WeekBounds = {
  startUtc: week.endUtc,
  endUtc: Date.parse('2027-01-10T21:00:00Z'),
  endDate: '2027-01-11',
  zone: week.zone,
};
const midweek = Date.parse('2026-12-30T12:00:00Z');
const task = (id: string, fields: Partial<Task> = {}): Task => ({
  ...DEFAULT_TASK,
  id,
  title: id,
  projectId: 'project',
  created: week.startUtc,
  ...fields,
});
const assigned = (id: string, assignmentId: string, fields: Partial<Task> = {}): Task => {
  const origin = { clientId: 'weekly-client', opId: assignmentId };
  return task(id, {
    weeklyPlanning: {
      format: 1,
      revision: {
        rank: { m: 1, idM: origin, a: 0, idA: null },
        origin,
        acceptedAtUtc: week.startUtc,
        cutoff: 'none',
      },
      assignment: { ...week, assignmentId },
    },
    ...fields,
  });
};
const archive = (...tasks: Task[]): ArchiveModel => ({
  task: {
    ids: tasks.map(({ id }) => id),
    entities: Object.fromEntries(tasks.map((entry) => [entry.id, entry])),
  },
  timeTracking: { project: {}, tag: {} },
  lastTimeTrackingFlush: 0,
});

type ArchivePart = typeof STORE_NAMES.ARCHIVE_YOUNG | typeof STORE_NAMES.ARCHIVE_OLD;

describe('WeeklyTaskService.readOverview', () => {
  let dbName: string;
  let connections: Set<IDBDatabase>;
  let writeTransactions: string[][];
  let failedPart: ArchivePart | undefined;
  let wallUtc: number;
  let store: Store;
  let archiveDb: ArchiveDbAdapter;
  let clock: ServerClock;

  beforeEach(() => {
    dbName = `${DB_NAME}-weekly-overview-${crypto.randomUUID()}`;
    connections = new Set();
    writeTransactions = [];
    failedPart = undefined;
    wallUtc = midweek;
    spyOn(Date, 'now').and.callFake(() => wallUtc);
    spyOn(performance, 'now').and.returnValue(0);
    const open = indexedDB.open.bind(indexedDB);
    spyOn(indexedDB, 'open').and.callFake((name, version) => {
      if (name !== DB_NAME)
        throw new Error(`Unexpected database in overview fixture: ${name}`);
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
            if (mode === 'readwrite') writeTransactions.push(names);
            if (
              (!mode || mode === 'readonly') &&
              failedPart &&
              names.includes(failedPart)
            ) {
              throw new DOMException('Synthetic archive read failure', 'UnknownError');
            }
            return transaction(names, mode, options);
          },
        );
      });
      return request;
    });
  });

  afterEach(async () => {
    for (const connection of connections) connection.close();
    await deleteDB(dbName);
  });

  const setUp = (...active: Task[]): void => {
    TestBed.configureTestingModule({
      providers: [
        provideStore(
          { [TASK_FEATURE_NAME]: taskReducer },
          {
            initialState: {
              [TASK_FEATURE_NAME]: taskAdapter.setAll(active, initialTaskState),
            },
          },
        ),
      ],
    });
    store = TestBed.inject<Store>(Store);
    archiveDb = TestBed.inject(ArchiveDbAdapter);
    clock = TestBed.inject(ServerClock);
    if (active.length > 0) store.dispatch(allDataWasLoaded());
  };

  const observeTime = (serverUtc: number): void => {
    wallUtc = serverUtc;
    clock.observe(serverUtc, clock.startMeasurement());
  };

  const readOverview = (restoreTaskId?: string): Promise<Overview> => {
    const service: OverviewService = TestBed.inject(WeeklyTaskService);
    if (typeof service.readOverview !== 'function') {
      throw new Error('WeeklyTaskService.readOverview is missing');
    }
    return restoreTaskId === undefined
      ? service.readOverview()
      : service.readOverview({ restoreTaskId });
  };

  it('distinguishes initial empty active data from loaded empty data', async () => {
    setUp();
    observeTime(midweek);

    const initial = await readOverview();
    expect(initial.rows).toEqual([]);
    expect(initial.completeness).toEqual({ active: false, young: true, old: true });

    store.dispatch(allDataWasLoaded());
    const loaded = await readOverview();
    expect(loaded.rows).toEqual([]);
    expect(loaded.completeness).toEqual({ active: true, young: true, old: true });
  });

  it('offers planning for a legacy backlog task with the root write gate', async () => {
    const legacyTask = task('legacy', { created: Date.parse('2025-01-01T00:00:00Z') });
    setUp(legacyTask);
    observeTime(midweek);

    const overview = await TestBed.inject(WeeklyTaskService).readOverview();
    const [legacyRow] = overview.rows;
    expect(overview.completeness).toEqual({ active: true, young: true, old: true });
    expect(overview.timeStatus).toBe('confirmed');
    expect(legacyRow).toEqual(
      jasmine.objectContaining({
        taskId: legacyTask.id,
        source: 'active',
        state: 'backlog',
        cancellation: null,
        lastReturn: null,
        lastAdjustment: null,
      }),
    );
    expect(overview.writeAvailability).toEqual({ available: true });
    expect(legacyRow?.availableActions).toContain('plan');
  });

  for (const missing of [STORE_NAMES.ARCHIVE_YOUNG, STORE_NAMES.ARCHIVE_OLD] as const) {
    const youngFailed = missing === STORE_NAMES.ARCHIVE_YOUNG;
    const availableId = youngFailed ? 'old-visible' : 'young-visible';

    it(`distinguishes an empty ${youngFailed ? 'young' : 'old'} archive from a read failure and keeps the other rows`, async () => {
      setUp();
      store.dispatch(allDataWasLoaded());
      observeTime(midweek);
      const available = archive(task(availableId));
      if (youngFailed) {
        await archiveDb.saveArchiveOld(available);
      } else {
        await archiveDb.saveArchiveYoung(available);
      }

      const empty = await readOverview();
      expect(empty.completeness).toEqual({ active: true, young: true, old: true });
      expect(empty.rows.map(({ taskId }) => taskId)).toEqual([availableId]);
      expect(row(empty, availableId).source).toBe('archive');

      failedPart = missing;
      const partial = await readOverview();
      expect(partial.completeness).toEqual({
        active: true,
        young: !youngFailed,
        old: youngFailed,
      });
      expect(partial.rows.map(({ taskId }) => taskId)).toEqual([availableId]);
      expect(row(partial, availableId).source).toBe('archive');
    });
  }

  it('projects four states by ID with active precedence and uses native deadlines', async () => {
    const dueDay = '2026-12-31';
    const deadlineDay = '2027-01-02';
    const deadlineWithTime = Date.parse('2027-01-02T10:30:00Z');
    setUp(
      task('active-wins', { title: 'Same title', dueDay, priority: 'low' }),
      assigned('planned', 'plan-id', { title: 'Same title', deadlineDay, priority: 2 }),
    );
    observeTime(midweek);
    await archiveDb.saveArchiveYoung(
      archive(
        task('active-wins', { isDone: true, doneOn: midweek, priority: 3 }),
        task('closed', {
          isDone: true,
          doneOn: midweek,
          deadlineWithTime,
          priority: 'high',
        }),
      ),
    );
    await archiveDb.saveArchiveOld(
      archive(task('cancelled', { isDone: true, doneOn: midweek, wontDoOn: midweek })),
    );

    const overview = await readOverview();
    expect(overview.rows.map(({ taskId }) => taskId)).toEqual(
      jasmine.arrayWithExactContents(['active-wins', 'planned', 'closed', 'cancelled']),
    );
    expect(row(overview, 'active-wins')).toEqual(
      jasmine.objectContaining({ source: 'active', state: 'backlog', priority: 1 }),
    );
    expect(row(overview, 'active-wins').deadlineDay ?? null).toBeNull();
    expect(row(overview, 'active-wins').deadlineWithTime ?? null).toBeNull();
    expect(row(overview, 'planned')).toEqual(
      jasmine.objectContaining({
        source: 'active',
        state: 'planned',
        deadlineDay,
        priority: 2,
      }),
    );
    expect(row(overview, 'closed')).toEqual(
      jasmine.objectContaining({
        source: 'archive',
        state: 'closed',
        deadlineWithTime,
        priority: 3,
      }),
    );
    expect(row(overview, 'cancelled')).toEqual(
      jasmine.objectContaining({ source: 'archive', state: 'cancelled' }),
    );
  });

  it('normalizes numeric and stored string priorities from low to high', async () => {
    const priorities = [
      ['absent', undefined, null],
      ['legacy-low', 'low', 1],
      ['legacy-medium', 'medium', 2],
      ['legacy-high', 'high', 3],
      ['numeric-low', 1, 1],
      ['numeric-medium', 2, 2],
      ['numeric-high', 3, 3],
    ] as const;
    setUp(...priorities.map(([id, priority]) => task(id, { priority })));
    observeTime(midweek);

    const overview = await readOverview();
    for (const [id, , expected] of priorities) {
      expect(row(overview, id).priority ?? null)
        .withContext(id)
        .toBe(expected);
    }
  });

  const boundaryCases = [
    { label: 'ends one millisecond before cutoff', stampOffset: -2, state: 'planned' },
    { label: 'straddles cutoff', stampOffset: -1, state: 'backlog' },
    { label: 'starts at cutoff', stampOffset: 1, state: 'backlog' },
    { label: 'starts one millisecond after cutoff', stampOffset: 2, state: 'backlog' },
  ] as const;

  for (const { label, stampOffset, state } of boundaryCases) {
    it(`uses one clock interval when it ${label} and keeps return IDs distinct`, async () => {
      const weeklyReturnNotes = {
        x: {
          noteId: 'note-x',
          revision: { clientId: 'weekly-client', opId: 'note-x' },
          reason: 'Reason X',
        },
        y: {
          noteId: 'note-y',
          revision: { clientId: 'weekly-client', opId: 'note-y' },
          reason: 'Reason Y',
        },
      };
      setUp(assigned('active', 'x', { weeklyReturnNotes }));
      await archiveDb.saveArchiveOld(
        archive(assigned('archived', 'y', { weeklyReturnNotes })),
      );
      const stamp = week.endUtc + stampOffset;
      observeTime(stamp);
      const nowInterval = spyOn(clock, 'nowInterval').and.callThrough();

      const overview = await readOverview();
      expect(nowInterval.calls.all().map(({ returnValue }) => returnValue)).toEqual([
        { lowerUtc: stamp - 1, upperUtc: stamp + 1 },
      ]);
      const active = row(overview, 'active');
      const archived = row(overview, 'archived');
      expect(active.state).toBe(state);
      expect(archived.state).toBe(state);

      if (stampOffset === -2) {
        expect(overview.week).toEqual(jasmine.objectContaining(week));
        expect(active.lastReturn ?? null).toBeNull();
        expect(archived.lastReturn ?? null).toBeNull();
      }
      if (stampOffset > 0) {
        expect(overview.week).toEqual(jasmine.objectContaining(followingWeek));
        expect(active.lastReturn).toEqual(
          jasmine.objectContaining({
            endDate: week.endDate,
            assignmentId: 'x',
            reason: 'Reason X',
          }),
        );
        expect(archived.lastReturn).toEqual(
          jasmine.objectContaining({
            endDate: week.endDate,
            assignmentId: 'y',
            reason: 'Reason Y',
          }),
        );
      }
    });
  }

  it('previews one restore tree across archives with writes disabled', async () => {
    TestBed.overrideProvider(WEEKLY_TASK_WRITE_ENABLED, { useValue: false });
    setUp();
    store.dispatch(allDataWasLoaded());
    observeTime(midweek);
    const done = { isDone: true, doneOn: midweek - 1 };
    const parent = task('parent', { ...done, subTaskIds: ['child'] });
    const child = task('child', { ...done, parentId: parent.id });
    await archiveDb.saveArchiveYoung(archive(parent, child));
    await archiveDb.saveArchiveOld(archive(child));
    const activeBefore = structuredClone(
      await firstValueFrom(store.select(selectTaskFeatureState)),
    );
    const youngBefore = await archiveDb.loadArchiveYoung();
    const oldBefore = await archiveDb.loadArchiveOld();
    const dispatch = spyOn(store, 'dispatch').and.callThrough();
    writeTransactions.length = 0;
    expect(TestBed.inject(WEEKLY_TASK_WRITE_ENABLED)).toBeFalse();

    const overview = await readOverview(parent.id);
    expect(overview.restorePreview).toEqual(
      jasmine.objectContaining({
        ok: true,
        value: jasmine.objectContaining({
          participantIds: jasmine.arrayWithExactContents([parent.id, child.id]),
        }),
      }),
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(await firstValueFrom(store.select(selectTaskFeatureState))).toEqual(
      activeBefore,
    );
    expect(await archiveDb.loadArchiveYoung()).toEqual(youngBefore);
    expect(await archiveDb.loadArchiveOld()).toEqual(oldBefore);
    expect(writeTransactions).toEqual([]);
  });

  it('reports an incomplete restore preview and keeps the available archive row', async () => {
    setUp();
    store.dispatch(allDataWasLoaded());
    observeTime(midweek);
    await archiveDb.saveArchiveYoung(archive(task('parent', { subTaskIds: ['child'] })));
    await archiveDb.saveArchiveOld(archive(task('child', { parentId: 'parent' })));
    failedPart = STORE_NAMES.ARCHIVE_OLD;

    const overview = await readOverview('parent');
    expect(overview.completeness).toEqual({ active: true, young: true, old: false });
    expect(overview.rows.map(({ taskId }) => taskId)).toEqual(['parent']);
    expect(overview.restorePreview).toEqual(
      jasmine.objectContaining({ ok: false, error: 'incompleteSnapshot' }),
    );
  });
});
