import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { addSubTask } from '../store/task.actions';
import { DEFAULT_TASK, Task, TaskArchive } from '../task.model';
import { TaskDuplicateService } from '../task-duplicate.service';
import { TaskService } from '../task.service';
import { isCompletedTask } from '../util/is-wont-do-task';
import { getWeekBounds, WeekBounds } from './week-calendar';
import { applyAcceptedRestore, planRestore } from './weekly-restore-plan';
import {
  getLastReturn,
  getWeeklyState,
  prepareWeeklyTransition,
} from './weekly-task-state';
import { readFormatOnePlanningForTest } from './weekly-task-test-fixtures';

type Operation = { clientId: string; opId: string };
type Rank = { m: number; idM: Operation | null; a: number; idA: Operation | null };
type Cutoff = 'before' | 'atOrAfter' | 'none';
type Revision = { rank: Rank; origin: Operation; acceptedAtUtc: number; cutoff: Cutoff };
type Assignment = WeekBounds & { assignmentId: string };
type Intent =
  | { kind: 'plan'; week: WeekBounds }
  | { kind: 'cancel' | 'unplan'; reason: string }
  | { kind: 'close' | 'reopen' }
  | { kind: 'editDoneOn'; doneOn: number };
type Time = { nowUtc: number; interval?: { lowerUtc: number; upperUtc: number } };
type Origin = Parameters<typeof prepareWeeklyTransition>[2];
type Accepted = Extract<
  ReturnType<typeof prepareWeeklyTransition>,
  { ok: true }
>['value'];
type Plan = Extract<ReturnType<typeof planRestore>, { ok: true }>['value'];
type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const value = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error('Expected an accepted result');
  return result.value;
};
const rejected = <E extends string>(error: E): { ok: false; error: E } => ({
  ok: false,
  error,
});

const calendar = { zone: 'Europe/Moscow', weekStart: 1 };
const cutoff = Date.parse('2027-01-03T21:00:00Z');
const week = getWeekBounds(cutoff - 1, calendar);
const x: Assignment = { assignmentId: 'x', ...week };
const { zone } = week;
const returnX = { assignmentId: 'x', endUtc: cutoff, endDate: '2027-01-04', zone };
const t0 = { assignmentId: 't0', endUtc: week.startUtc, endDate: '2026-12-28', zone };
const op = (opId: string): Operation => ({ clientId: 'device', opId });
const revision = (m: number, id: string, utc: number, side: Cutoff): Revision => ({
  rank: { m, idM: op(id), a: 0, idA: null },
  origin: op(id),
  acceptedAtUtc: utc,
  cutoff: side,
});
const initial = revision(2, x.assignmentId, x.startUtc, 'atOrAfter');
const notes = {
  t0: { noteId: 'note-0', revision: op('note-0'), reason: 'Reason for T0' },
  x: { noteId: 'note-x', revision: op('note-x'), reason: 'Reason for X' },
};
const previous = { ...t0, reason: notes.t0.reason };
const returned = { ...returnX, reason: notes.x.reason };
const task = (fields: Partial<Task> = {}): Task => ({
  ...DEFAULT_TASK,
  id: 'task',
  projectId: 'project',
  created: 0,
  ...fields,
});
const planning = { format: 1, revision: initial, assignment: x, lastReturn: t0 } as const;
const planned = (fields: Partial<Task> = {}): Task =>
  task(
    structuredClone({ weeklyPlanning: planning, weeklyReturnNotes: notes, ...fields }),
  );
const at = (nowUtc: number): Time => ({
  nowUtc,
  interval: { lowerUtc: nowUtc, upperUtc: nowUtc },
});
const before = at(cutoff - 1);
const boundary = at(cutoff);
const after = at(cutoff + 1);
const origin = (
  source: Task,
  id: string,
  time: Time,
  kind: 'manual' | 'auto' = 'manual',
): Origin => {
  const sourcePlanning = readFormatOnePlanningForTest(source.weeklyPlanning);
  return {
    operation: op(id),
    requestId: `request-${id}`,
    kind,
    time,
    expectedToken: {
      taskId: source.id,
      location: 'active',
      native: [source.isDone, source.doneOn ?? null, source.wontDoOn ?? null] as const,
      revision: sourcePlanning?.revision ?? null,
      assignmentId: sourcePlanning?.assignment?.assignmentId ?? null,
    },
  };
};
// Null native dates clear those fields. weeklyPlanning replaces the whole group.
const stored = (source: Task, change: Accepted): Task => {
  const { doneOn, wontDoOn } = change.fields;
  return {
    ...source,
    ...change.fields,
    doneOn: doneOn ?? undefined,
    wontDoOn: wontDoOn ?? undefined,
  };
};
const transition = (source: Task, intent: Intent, id: string, time = before): Task => {
  const change = prepareWeeklyTransition(source, intent, origin(source, id, time));
  return stored(source, value<Accepted>(change));
};
const cancel = { kind: 'cancel', reason: '  Synthetic reason  ' } as const;
const close = { kind: 'close' } as const;
const unplan = { kind: 'unplan', reason: 'Adapted the plan' } as const;

it('reads legacy open, closed and cancelled TASK records, including a stale native stamp', () => {
  const done = { isDone: true, doneOn: cutoff - 3 };
  for (const [source, state] of [
    [task(), 'backlog'],
    [task({ ...done, wontDoOn: cutoff - 4 }), 'closed'],
    [task({ ...done, wontDoOn: done.doneOn }), 'cancelled'],
  ] as const) {
    expect(getWeeklyState(source, after)).toBe(state);
    expect(getLastReturn(source, after)).toBeUndefined();
  }
});

it('projects X at −1/0/+1 and on cold rereads without changing the saved branch or notes', () => {
  const source = planned();
  const snapshot = structuredClone(source);
  expect(getWeeklyState(source, before)).toBe('planned');
  expect(getLastReturn(source, before)).toEqual(previous);
  for (const time of [boundary, after, at(Date.parse('2027-02-01T21:00:00Z'))]) {
    expect(getWeeklyState(source, time)).toBe('backlog');
    expect(getLastReturn(source, time)).toEqual(returned);
    expect(source).toEqual(snapshot);
  }
});

describe('prepareWeeklyTransition', () => {
  for (const [intent, { nowUtc }, classification, lastReturn] of [
    [close, before, 'before', t0],
    [close, boundary, 'atOrAfter', returnX],
    [close, after, 'atOrAfter', returnX],
    [cancel, before, 'before', t0],
    [cancel, boundary, 'atOrAfter', returnX],
    [unplan, before, 'before', t0],
  ] as const) {
    it(`captures the whole ${intent.kind} branch at cutoff ${String(nowUtc - cutoff)} ms`, () => {
      const source = planned();
      const kind = intent.kind;
      const input = origin(source, kind, at(nowUtc));
      const { kind: mode, time: clock, ...provenance } = input;
      const expected: Accepted = {
        taskId: source.id,
        kind,
        origin: mode,
        ...provenance,
        extinguishedAssignmentId: x.assignmentId,
        acceptedAtUtc: clock.nowUtc,
        cutoff: classification,
        fields: {
          isDone: kind !== 'unplan',
          doneOn: kind === 'unplan' ? null : nowUtc,
          wontDoOn: kind === 'cancel' ? nowUtc : null,
          weeklyPlanning: {
            format: 1,
            lastReturn,
            revision: revision(3, kind, nowUtc, classification),
            ...(kind === 'cancel' && {
              cancellation: { transitionId: kind, reason: intent.reason },
            }),
            ...(kind === 'unplan' && {
              lastAdjustment: { transitionId: kind, reason: intent.reason },
            }),
          },
        },
      };
      const result = prepareWeeklyTransition(source, intent, input);
      expect(result).toEqual({ ok: true, value: expected });
      const updated = stored(source, value<Accepted>(result));
      expect(updated.weeklyReturnNotes).toEqual(notes);
      expect(getLastReturn(updated, after)).toEqual(
        nowUtc < cutoff ? previous : returned,
      );
    });
  }

  it('retains T0 and the separate adaptation through replan and close of one repeat instance', () => {
    const source = planned({ id: 'instance-a', parentId: 'root', repeatCfgId: 'repeat' });

    const open = transition(source, unplan, 'adjust');
    const chosen = transition(open, { kind: 'plan', week }, 'second-assignment');
    const closed = transition(chosen, close, 'close');
    expect(readFormatOnePlanningForTest(chosen.weeklyPlanning)?.assignment).toEqual({
      ...week,
      assignmentId: 'second-assignment',
    });
    expect(readFormatOnePlanningForTest(closed.weeklyPlanning)?.lastAdjustment).toEqual({
      transitionId: 'adjust',
      reason: unplan.reason,
    });
    expect(getLastReturn(closed, after)).toEqual(previous);
  });

  it('opens the same ID and records a distinct re-cancellation in the same millisecond', () => {
    const first = transition(planned(), cancel, 'cancel-1');
    const reopened = transition(first, { kind: 'reopen' }, 'reopen');
    const second = transition(reopened, { ...cancel, reason: 'New reason' }, 'cancel-2');
    expect(reopened.id).toBe(first.id);
    expect(getWeeklyState(reopened, before)).toBe('backlog');
    expect(getLastReturn(reopened, after)).toEqual(previous);
    expect(second.doneOn).toBe(first.doneOn);
    expect(readFormatOnePlanningForTest(second.weeklyPlanning)?.cancellation).toEqual({
      transitionId: 'cancel-2',
      reason: 'New reason',
    });
    expect(isCompletedTask(second)).toBeFalse();
    const closed = transition(reopened, close, 'close');
    expect(isCompletedTask(closed)).toBeTrue();
    expect(
      readFormatOnePlanningForTest(closed.weeklyPlanning)?.cancellation,
    ).toBeUndefined();
  });

  for (const intent of [close, cancel]) {
    it(`corrects ${intent.kind} analytics across cutoff and retains the captured branch`, () => {
      const terminal = transition(planned(), intent, 'terminal');
      const edit = { kind: 'editDoneOn', doneOn: cutoff + 1 } as const;
      const corrected = transition(terminal, edit, 'analytics', after);
      const wontDoOn = intent.kind === 'cancel' ? edit.doneOn : undefined;
      expect(corrected).toEqual({ ...terminal, doneOn: edit.doneOn, wontDoOn });
      expect(isCompletedTask(corrected)).toBe(intent.kind === 'close');
    });
  }

  it('gives manual unplan a higher generation than auto close from the same parent revision', () => {
    const parent = planned({ id: 'parent', subTaskIds: ['child'] });
    const autoInput = origin(parent, 'z-auto', before, 'auto');
    const auto = value<Accepted>(prepareWeeklyTransition(parent, close, autoInput));
    const manual = transition(parent, unplan, 'a-manual');
    expect(auto.fields.weeklyPlanning?.revision.rank).toEqual({
      ...initial.rank,
      a: 1,
      idA: op('z-auto'),
    });
    expect(readFormatOnePlanningForTest(manual.weeklyPlanning)?.revision.rank).toEqual({
      m: 3,
      idM: op('a-manual'),
      a: 0,
      idA: null,
    });
    expect(prepareWeeklyTransition(manual, close, autoInput)).toEqual(
      rejected('staleTask'),
    );
  });

  it('rejects invalid input, cold or crossing clocks, missing tasks and stale selections', () => {
    const source = planned();
    const snapshot = structuredClone(source);
    const input = origin(source, 'attempt', before);
    const interval = { lowerUtc: cutoff - 1, upperUtc: cutoff };
    const crossing = { nowUtc: cutoff, interval };
    const plan = { kind: 'plan', week } as const;
    for (const [candidate, intent, context, error] of [
      [source, { ...cancel, reason: '' }, input, 'invalidInput'],
      [source, { ...cancel, reason: ' \t\n' }, input, 'invalidInput'],
      [source, { ...unplan, reason: ' ' }, input, 'invalidInput'],
      [source, close, { ...input, time: crossing }, 'uncertainTime'],
      [source, close, { ...input, time: { nowUtc: cutoff } }, 'uncertainTime'],
      [undefined, close, input, 'missingTask'],
      [task({ isDone: true, doneOn: cutoff - 2 }), close, input, 'staleTask'],
      [source, plan, { ...input, time: boundary }, 'staleWeek'],
    ] as const) {
      const result = prepareWeeklyTransition(candidate, intent, context);
      expect(result).withContext(error).toEqual(rejected(error));
    }
    expect(source).toEqual(snapshot);
  });
});

// The restore token is opaque. Each per-ID application describes all three parts.
const layer = (...tasks: Task[]): TaskArchive => ({
  ids: tasks.map(({ id }) => id),
  entities: Object.fromEntries(tasks.map((entity) => [entity.id, entity])),
});
const child = task({ id: 'child', parentId: 'root' });
const root = (): Task => planned({ id: 'root', subTaskIds: ['child'] });
const keep = { kind: 'keep' } as const;
const remove = { kind: 'remove', expectedFingerprint: jasmine.any(String) } as const;
const unchanged = { active: keep, young: keep, old: keep };
const preview = (
  active: TaskArchive,
  young: TaskArchive,
  old: TaskArchive,
  time = before,
): Plan => value<Plan>(planRestore('root', active, young, old, time));

describe('weekly restore plan', () => {
  it('uses the same preview and fresh plan and restores equal young/old copies only once', () => {
    const active = layer();
    const young = layer(root(), child);
    const old = layer(structuredClone(child));
    const snapshots = [active, young, old] as const;
    const fresh = preview(...structuredClone(snapshots), boundary);
    expect(fresh).toEqual(preview(...snapshots, boundary));
    const { byId } = applyAcceptedRestore(fresh, active, young, old);
    expect(Object.keys(byId).sort()).toEqual(['child', 'root']);
    expect(byId.child).toEqual({
      status: 'applied',
      active: { kind: 'set', task: child },
      young: remove,
      old: remove,
    });
    const change = byId.root.active;
    if (change.kind !== 'set') throw new Error('Expected restored root');
    expect(change.task.subTaskIds).toEqual(['child']);
    const restoredPlanning = readFormatOnePlanningForTest(change.task.weeklyPlanning);
    expect(restoredPlanning?.assignment).toBeUndefined();
    expect(restoredPlanning?.lastReturn).toEqual(returnX);
    const restored = layer(change.task, child);
    expect(applyAcceptedRestore(fresh, restored, layer(), old).byId.child.old).toEqual(
      remove,
    );
  });

  it('reopens legacy and weekly archived TASKs and preserves only an existing T0 before cutoff', () => {
    const source = planned({ id: 'root' });
    const closed = transition(source, close, 'close');
    const native = task({ id: 'root', isDone: true, doneOn: cutoff - 2 });
    for (const archived of [source, closed, native]) {
      const old = layer(archived);
      const plan = preview(layer(), layer(), old);
      const change = applyAcceptedRestore(plan, layer(), layer(), old).byId.root.active;
      if (change.kind !== 'set') throw new Error('Expected restored root');
      expect(change.task.id).toBe(archived.id);
      expect(getWeeklyState(change.task, after)).toBe('backlog');
      expect(getLastReturn(change.task, after)).toEqual(
        archived === native ? undefined : previous,
      );
    }
  });

  it('rejects conflicting copies before acceptance and preserves both as unresolved after acceptance', () => {
    const active = layer();
    const young = layer(root(), child);
    const old = layer({ ...child, title: 'Conflicting copy' });
    const accepted = preview(active, young, layer(child));
    const snapshot = structuredClone([active, young, old]);
    expect(planRestore('root', active, young, old, before)).toEqual(
      rejected('ambiguousRestore'),
    );
    const result = applyAcceptedRestore(accepted, active, young, old);
    expect(result.byId.child).toEqual({ ...unchanged, status: 'unresolved' });
    expect([active, young, old]).toEqual(snapshot);
  });

  it('invalidates preview on a child edit and keeps the winning reparent during delivery', () => {
    const young = layer(root());
    const old = layer();
    const original = layer(child);
    const accepted = preview(original, young, old);
    expect(
      applyAcceptedRestore(accepted, original, young, old).byId.child.active,
    ).toEqual(keep);
    const edited = layer({ ...child, isDone: true, doneOn: cutoff - 2 });
    const parent = task({ id: 'other-parent', subTaskIds: ['child'] });
    const active = layer(parent, { ...child, parentId: parent.id });
    expect(preview(edited, young, old).token).not.toBe(accepted.token);
    expect(preview(active, young, old).token).not.toBe(accepted.token);
    const { byId } = applyAcceptedRestore(accepted, active, young, old);
    expect(byId.child).toEqual({ ...unchanged, status: 'superseded' });
    expect(byId[parent.id]).toBeUndefined();
    const rootChange = byId.root.active;
    if (rootChange.kind !== 'set') throw new Error('Expected restored root');
    expect(rootChange.task.subTaskIds).toEqual([]);
  });
});

it('copies a completed child as closed and a cancelled child as open without weekly facts', () => {
  const finishedChild = (id: string, intent: Intent): Task =>
    transition(planned({ id, title: id, parentId: 'root' }), intent, id);
  const subTasks = [finishedChild('closed', close), finishedChild('cancelled', cancel)];
  const source = { ...root(), subTaskIds: ['closed', 'cancelled'], subTasks };
  const snapshot = structuredClone(source);
  const factory = jasmine
    .createSpy<TaskService['createNewTaskWithDefaults']>()
    .and.callFake(({ additional, title }) =>
      task({ ...additional, title: title ?? '', id: `copy-${title ?? ''}` }),
    );
  const dispatch = jasmine.createSpy<(action: ReturnType<typeof addSubTask>) => void>();
  const tasks = { add: (): string => 'copy', createNewTaskWithDefaults: factory };
  TestBed.configureTestingModule({
    providers: [
      { provide: TaskService, useValue: tasks },
      { provide: Store, useValue: { dispatch } },
    ],
  });
  expect(TestBed.inject(TaskDuplicateService).duplicate(source)).toBe('copy');
  const copies = dispatch.calls.allArgs().map(([action]) => action.task);
  const copiedChild = { parentId: 'copy', notes: undefined };
  expect(copies).toEqual([
    task({ ...copiedChild, title: 'closed', id: 'copy-closed', isDone: true }),
    task({ ...copiedChild, title: 'cancelled', id: 'copy-cancelled' }),
  ]);
  expect(source).toEqual(snapshot);
});
