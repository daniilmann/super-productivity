import type { ActionReducer } from '@ngrx/store';
import { convertOpToAction } from '../../../op-log/apply/operation-converter.util';
import { toLwwUpdateActionType } from '../../../op-log/core/lww-update-action-types';
import {
  ActionType,
  OpType,
  type LwwUpdateMode,
  type LwwUpdatePayload,
  type Operation,
} from '../../../op-log/core/operation.types';
import { appStateFeatureKey } from '../../../root-store/app-state/app-state.reducer';
import { lwwUpdateMetaReducer } from '../../../root-store/meta/task-shared-meta-reducers/lww-update.meta-reducer';
import { taskSharedCrudMetaReducer } from '../../../root-store/meta/task-shared-meta-reducers/task-shared-crud.reducer';
import {
  PROJECT_FEATURE_NAME,
  initialProjectState,
} from '../../project/store/project.reducer';
import { TAG_FEATURE_NAME, initialTagState } from '../../tag/store/tag.reducer';
import { TASK_FEATURE_NAME, initialTaskState, taskReducer } from '../store/task.reducer';
import type { Task } from '../task.model';
import { getWeekBounds } from './week-calendar';
import { mergeCapturedWeeklyGroups } from './weekly-task-merge';
import {
  getLastReturn,
  getWeeklyState,
  getWeeklyToken,
  hasUnsupportedWeeklyFormat,
  prepareWeeklyTransition,
  type WeeklyOperation,
  type WeeklyPlanning,
  type WeeklyResult,
  type WeeklyReturnNotes,
} from './weekly-task-state';

const calendar = { zone: 'Europe/Moscow', weekStart: 1 };
const cutoff = Date.parse('2027-01-03T21:00:00Z');
const delivery = cutoff + 60_000;
const x = { assignmentId: 'x', ...getWeekBounds(cutoff - 1, calendar) };
const t0 = {
  assignmentId: 't0',
  endUtc: x.startUtc,
  endDate: '2026-12-28',
  zone: x.zone,
};
const at = (nowUtc: number): Parameters<typeof getWeeklyState>[1] => ({
  nowUtc,
  interval: { lowerUtc: nowUtc, upperUtc: nowUtc },
});
const origin = (clientId: string, opId: string): WeeklyOperation => ({ clientId, opId });
const xOrigin = origin('first-device', 'initial-plan');
const closeOrigin = origin('ä-device', 'cancel-x');
const planOrigin = origin('z-device', 'plan-y');
const cancellationReason = 'Synthetic cancellation reason';
const titleOrigin = origin('editor', 'title-edit');
const priorityOrigin = origin('editor', 'priority-edit');
const xNote = {
  noteId: 'note-x',
  revision: origin('note-device', 'note-x-op'),
  reason: 'Reason for the provisional return X',
};
const t0Note = {
  noteId: 'note-t0',
  revision: origin('first-device', 'note-t0-op'),
  reason: 'Reason for T0',
};

const legacy: Task = {
  id: 'legacy-task',
  title: 'Synthetic v4 task',
  projectId: '',
  created: Date.parse('2026-12-20T12:00:00Z'),
  isDone: false,
  tagIds: [],
  subTaskIds: [],
  attachments: [],
  timeSpentOnDay: {},
  timeSpent: 0,
  timeEstimate: 0,
};
const planning: WeeklyPlanning = {
  format: 1,
  revision: {
    rank: { m: 1, idM: xOrigin, a: 0, idA: null },
    origin: xOrigin,
    acceptedAtUtc: x.startUtc,
    cutoff: 'none',
  },
  assignment: x,
  lastReturn: t0,
};
const base: Task & { weeklyPlanning: WeeklyPlanning } = {
  ...legacy,
  id: 'weekly-task',
  title: 'Original title',
  priority: 1,
  weeklyPlanning: planning,
  weeklyReturnNotes: { t0: t0Note },
};

const accepted = <T>(result: WeeklyResult<T>): T => {
  if (!result.ok) throw new Error(`Expected success, got ${result.error}`);
  return result.value;
};

const capture = (
  intent: Parameters<typeof prepareWeeklyTransition>[1],
  operation: WeeklyOperation,
  nowUtc: number,
): Task & { weeklyPlanning?: WeeklyPlanning } => {
  const { fields } = accepted(
    prepareWeeklyTransition(base, intent, {
      operation,
      requestId: `request-${operation.opId}`,
      kind: 'manual',
      time: at(nowUtc),
      expectedToken: getWeeklyToken(base, 'active'),
    }),
  );
  return {
    ...base,
    ...fields,
    doneOn: fields.doneOn ?? undefined,
    wontDoOn: fields.wontDoOn ?? undefined,
  };
};
const cancel = (op: WeeklyOperation): ReturnType<typeof capture> =>
  capture({ kind: 'cancel', reason: cancellationReason }, op, cutoff - 1);
const planY = (operation: WeeklyOperation): ReturnType<typeof capture> =>
  capture({ kind: 'plan', week: getWeekBounds(cutoff, calendar) }, operation, cutoff);

type WireTask = Omit<Task, 'weeklyPlanning'> & { weeklyPlanning?: unknown };
type WireOperation = Omit<Operation, 'opType'> & { opType: `${OpType}` };

const operation = (
  id: string,
  spec: Pick<
    WireOperation,
    'actionType' | 'opType' | 'entityType' | 'entityId' | 'payload'
  >,
): WireOperation => ({
  id,
  clientId: 'deliveryDevice',
  vectorClock: { deliveryDevice: 1 },
  timestamp: delivery,
  schemaVersion: 4,
  ...spec,
});

const lww = (
  id: string,
  lwwUpdateMode: LwwUpdateMode,
  changes: Partial<WireTask>,
  clearedFields?: readonly (keyof Task)[],
): WireOperation =>
  operation(id, {
    actionType: toLwwUpdateActionType('TASK'),
    opType: OpType.Update,
    entityType: 'TASK',
    entityId: base.id,
    payload: {
      lwwUpdateMode,
      entityChanges: [],
      actionPayload: { id: base.id, ...changes },
      ...(clearedFields && { clearedFields }),
    } satisfies LwwUpdatePayload,
  });

const emptyState = {
  [TASK_FEATURE_NAME]: initialTaskState,
  [PROJECT_FEATURE_NAME]: initialProjectState,
  [TAG_FEATURE_NAME]: initialTagState,
  [appStateFeatureKey]: { todayStr: '2027-01-04', startOfNextDayDiffMs: 0 },
};
type ReplayState = typeof emptyState;
const reduceTask: ActionReducer<ReplayState> = (state = emptyState, action) => ({
  ...state,
  [TASK_FEATURE_NAME]: taskReducer(state[TASK_FEATURE_NAME], action),
});
const reducer = lwwUpdateMetaReducer(
  taskSharedCrudMetaReducer(reduceTask),
) as ActionReducer<ReplayState>;

const deliver = (state: ReplayState, op: WireOperation): ReplayState => {
  // Exercise the JSON boundary, including omitted fields and out-of-band clears.
  const wire: unknown = JSON.parse(JSON.stringify(op));
  return reducer(state, convertOpToAction(wire as Operation));
};
const load = (...tasks: WireTask[]): ReplayState =>
  deliver(
    emptyState,
    operation('synthetic-v4-snapshot', {
      actionType: ActionType.LOAD_ALL_DATA,
      opType: 'SYNC_IMPORT',
      entityType: 'ALL',
      payload: {
        task: {
          ...initialTaskState,
          ids: tasks.map(({ id }) => id),
          entities: Object.fromEntries(tasks.map((task) => [task.id, task])),
        },
      },
    }),
  );

const read = (state: ReplayState, id = base.id): Task => {
  const task = state[TASK_FEATURE_NAME].entities[id];
  if (!task) throw new Error(`Missing synthetic task ${id}`);
  return task;
};

type CapturedFields = Partial<Omit<Task, 'doneOn' | 'wontDoOn'>> & {
  doneOn?: number | null;
  wontDoOn?: number | null;
};
const lifecycle = (task: CapturedFields): CapturedFields => ({
  isDone: task.isDone,
  doneOn: task.doneOn ?? null,
  wontDoOn: task.wontDoOn ?? null,
  weeklyPlanning: task.weeklyPlanning,
});

describe('mergeCapturedWeeklyGroups', () => {
  const originOrder = [
    { key: 'client ID', high: origin('ä-device', 'a'), low: origin('z-device', 'z') },
    { key: 'operation ID', high: origin('device', 'ä'), low: origin('device', 'z') },
  ];

  for (const { key, high, low } of originOrder) {
    it(`chooses an entire lifecycle by the byte order of the ${key}`, () => {
      for (const [winner, loser] of [
        [cancel(high), planY(low)],
        [planY(high), cancel(low)],
      ]) {
        expect(winner.weeklyPlanning?.revision.rank.m).toBe(2);
        expect(loser.weeklyPlanning?.revision.rank.m).toBe(2);
        for (const [local, incoming] of [
          [winner, loser],
          [loser, winner],
        ]) {
          const result = accepted<CapturedFields>(
            mergeCapturedWeeklyGroups(base, local, incoming),
          );
          expect(lifecycle(result)).toEqual(lifecycle(winner));
        }
      }
    });
  }

  it('diagnoses different outcomes at the same rank without changing the known row', () => {
    const known = cancel(closeOrigin);
    const original = structuredClone(known);
    const result: WeeklyResult<unknown, unknown> = mergeCapturedWeeklyGroups(
      base,
      known,
      planY(closeOrigin),
    );

    expect(result.ok).toBeFalse();
    if (!result.ok) {
      expect(result.error).toBeDefined();
      expect(JSON.stringify(result.error)).not.toContain(cancellationReason);
    }
    expect(known).toEqual(original);
  });

  it('merges notes by assignment and keeps separately proven title and priority edits', () => {
    const terminal = cancel(closeOrigin);
    const preferred = { noteId: 'a', revision: origin('notes', 'ä'), reason: 'Edit A' };
    const other = { noteId: 'b', revision: origin('notes', 'z'), reason: 'Edit B' };
    const local: Task = {
      ...terminal,
      title: 'Edited title',
      weeklyFieldOrigins: { title: titleOrigin },
      weeklyReturnNotes: { t0: preferred },
    };
    const incoming: Task = {
      ...base,
      priority: 3,
      weeklyFieldOrigins: { priority: priorityOrigin },
      weeklyReturnNotes: { t0: other, x: xNote },
    };
    const result = accepted<CapturedFields>(
      mergeCapturedWeeklyGroups(base, local, incoming),
    );

    expect(lifecycle(result)).toEqual(lifecycle(terminal));
    expect(result.weeklyReturnNotes).toEqual({ t0: preferred, x: xNote });
    expect(result.title).toBe(local.title);
    expect(result.priority).toBe(incoming.priority);
    expect(result.weeklyFieldOrigins).toEqual({
      title: titleOrigin,
      priority: priorityOrigin,
    });
  });
});

describe('Weekly TASK v4 compatibility through operation replay', () => {
  beforeEach(() => {
    spyOn(Date, 'now').and.returnValue(delivery);
  });

  it('projects native v4 rows without adding history and preserves new groups on reload', () => {
    const closed = { ...legacy, id: 'legacy-done', isDone: true, doneOn: cutoff - 2 };
    const cancelled = { ...closed, id: 'legacy-cancelled', wontDoOn: closed.doneOn };
    const current: Task = {
      ...base,
      title: 'Edited title',
      weeklyFieldOrigins: { title: titleOrigin },
    };
    const loaded = load(legacy, closed, cancelled, current);
    const reloaded = load(...loaded[TASK_FEATURE_NAME].ids.map((id) => read(loaded, id)));

    const expected = [
      { task: legacy, weeklyState: 'backlog' },
      { task: closed, weeklyState: 'closed' },
      { task: cancelled, weeklyState: 'cancelled' },
    ] as const;
    for (const { task, weeklyState } of expected) {
      const row = read(reloaded, task.id);
      expect(row).toEqual(task);
      expect(getWeeklyState(row, at(delivery))).toBe(weeklyState);
      expect(getLastReturn(row, at(delivery))).toBeUndefined();
      for (const key of ['weeklyPlanning', 'weeklyReturnNotes', 'weeklyFieldOrigins']) {
        expect(Object.hasOwn(row, key)).withContext(key).toBeFalse();
      }
    }
    expect(read(reloaded)).toEqual(current);
  });

  it('preserves the unknown app format and rejects a native lifecycle change to the row', () => {
    const unknownPlanning = { format: 99, extension: { values: [null, 3, 'future'] } };
    const row = { ...base, weeklyPlanning: unknownPlanning };
    const loaded = load(row);
    const current = read(loaded);
    expect<unknown>(current.weeklyPlanning).toEqual(unknownPlanning);
    expect(hasUnsupportedWeeklyFormat(current)).toBeTrue();

    const nativeDone = operation('legacy-completion', {
      actionType: ActionType.TASK_SHARED_UPDATE,
      opType: OpType.Update,
      entityType: 'TASK',
      entityId: row.id,
      payload: { task: { id: row.id, changes: { isDone: true } } },
    });
    expect<unknown>(read(deliver(loaded, nativeDone))).toEqual(row);
    expect<unknown>(read(load(current)).weeklyPlanning).toEqual(unknownPlanning);
  });

  it('keeps the winning cancellation, an explicit priority and a separate note across patch and replace', () => {
    const terminal = cancel(closeOrigin);
    const planned = planY(planOrigin);
    const title = lww('explicit-title', 'patch', {
      title: 'Edited title',
      weeklyFieldOrigins: { title: titleOrigin },
    });
    const priority = lww('explicit-priority', 'patch', {
      priority: 3,
      weeklyFieldOrigins: { priority: priorityOrigin },
    });
    const notes: WeeklyReturnNotes = { x: xNote };
    const note = lww('explicit-return-note', 'patch', { weeklyReturnNotes: notes });
    const patch = lww(
      'resolution',
      'patch',
      { isDone: planned.isDone, weeklyPlanning: planned.weeklyPlanning },
      ['doneOn', 'wontDoOn'],
    );
    // The full DTO carries stale ordinary values and no proof of an edit to them.
    const replace = lww('resolution', 'replace', planned);
    const initial = [title, priority, note].reduce(deliver, load(terminal));
    const patched = deliver(initial, patch);
    const replaced = deliver(initial, replace);
    const row = read(replaced);

    expect(row).toEqual(read(patched));
    expect(row).toEqual({
      ...terminal,
      modified: delivery,
      title: 'Edited title',
      priority: 3,
      weeklyFieldOrigins: { title: titleOrigin, priority: priorityOrigin },
      weeklyReturnNotes: { t0: t0Note, x: xNote },
    });
    expect(getWeeklyState(row, at(delivery))).toBe('cancelled');
    expect(getLastReturn(row, at(delivery))).toEqual({ ...t0, reason: t0Note.reason });
    expect(read(deliver(patched, patch))).toEqual(row);
    expect(read(deliver(replaced, replace))).toEqual(row);
  });

  it('retracts a preliminary return after late delivery in both orders with its note', () => {
    const terminal = cancel(closeOrigin);
    const { isDone, doneOn, wontDoOn, weeklyPlanning } = terminal;
    const close = lww('cancel-before-cutoff', 'patch', {
      isDone,
      doneOn,
      wontDoOn,
      weeklyPlanning,
    });
    const note = lww('note-after-cutoff', 'patch', { weeklyReturnNotes: { x: xNote } });
    const initial = load(base);
    const noted = deliver(initial, note);
    expect(getLastReturn(read(noted), at(delivery))?.reason).toBe(xNote.reason);

    const actual = read(deliver(noted, close));
    expect(actual).toEqual(read(deliver(deliver(initial, close), note)));
    expect(lifecycle(actual)).toEqual(lifecycle(terminal));
    expect(actual.weeklyReturnNotes).toEqual({ t0: t0Note, x: xNote });
    expect(getLastReturn(actual, at(delivery))).toEqual({ ...t0, reason: t0Note.reason });
  });

  it('accepts a proven title edit and an explicit priority clear in both encodings', () => {
    const changes = {
      title: 'Explicit replacement title',
      weeklyFieldOrigins: { title: titleOrigin, priority: priorityOrigin },
    };
    const rowWithoutPriority = { ...base };
    delete rowWithoutPriority.priority;
    const patch = lww('edit', 'patch', changes, ['priority']);
    const replace = lww('edit', 'replace', { ...rowWithoutPriority, ...changes });
    for (const op of [patch, replace]) {
      const row = read(deliver(load(base), op));
      expect(row.title).withContext(op.id).toBe(changes.title);
      expect(row.priority).toBeUndefined();
      expect(row.weeklyFieldOrigins).toEqual(changes.weeklyFieldOrigins);
      expect(row.weeklyPlanning).toEqual(base.weeklyPlanning);
      expect(row.weeklyReturnNotes).toEqual(base.weeklyReturnNotes);
    }
  });
});
