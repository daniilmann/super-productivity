import { deepEqual } from '@sp/sync-core';
import type { Task } from '../task.model';
import { isCompletedTask, isWontDoTask } from '../util/is-wont-do-task';
import { classifyCutoff, getWeekBounds, type WeekBounds } from './week-calendar';
import type { WeeklyDoneDateOrigin } from './weekly-task-done-date';

export type WeeklyState = 'cancelled' | 'closed' | 'planned' | 'backlog';
export type WeeklyOperation = Readonly<{ clientId: string; opId: string }>;
export type WeeklyPriorityOrigin = WeeklyOperation & Readonly<{ generation?: number }>;
export type WeeklyRank = Readonly<{
  m: number;
  idM: WeeklyOperation | null;
  a: number;
  idA: WeeklyOperation | null;
}>;
type Cutoff = 'before' | 'atOrAfter' | 'none';
type Revision = Readonly<{
  rank: WeeklyRank;
  origin: WeeklyOperation;
  acceptedAtUtc: number;
  cutoff: Cutoff;
}>;
type Assignment = Readonly<WeekBounds & { assignmentId: string }>;
type ReturnFact = Omit<Assignment, 'startUtc'>;
type Reason = Readonly<{ transitionId: string; reason: string }>;

export interface WeeklyPlanning {
  readonly format: 1;
  readonly revision: Revision;
  readonly assignment?: Assignment;
  readonly lastReturn?: ReturnFact;
  readonly cancellation?: Reason;
  readonly lastAdjustment?: Reason;
}

export const isKnownWeeklyPlanning = (
  planning: Task['weeklyPlanning'],
): planning is WeeklyPlanning => planning?.format === 1 && !!planning.revision;

export type WeeklyReturnNotes = Readonly<
  Record<string, Readonly<{ noteId: string; revision: WeeklyOperation; reason: string }>>
>;
export type WeeklyFieldOrigins = Readonly<{
  title?: WeeklyOperation;
  priority?: WeeklyPriorityOrigin;
  doneDate?: WeeklyDoneDateOrigin;
}>;

export interface WeeklyTime {
  nowUtc: number;
  interval?: { lowerUtc: number; upperUtc: number };
}

type Location = 'active' | 'young' | 'old';
interface WeeklyToken {
  taskId: string;
  location: Location;
  native: readonly [boolean, number | null, number | null];
  revision: Revision | null;
  assignmentId: string | null;
}

export type ActiveWeeklyIntent =
  | { kind: 'plan'; week: WeekBounds }
  | { kind: 'cancel' | 'unplan'; reason: string }
  | { kind: 'close' | 'reopen' };

type Intent = ActiveWeeklyIntent | { kind: 'editDoneOn'; doneOn: number };

interface Origin {
  operation: WeeklyOperation;
  requestId: string;
  kind: 'manual' | 'auto';
  time: WeeklyTime;
  expectedToken: WeeklyToken;
}

type WeeklyFields = {
  isDone: boolean;
  doneOn: number | null;
  wontDoOn: number | null;
  weeklyPlanning?: WeeklyPlanning;
};

interface AcceptedChange {
  taskId: string;
  kind: Intent['kind'];
  origin: Origin['kind'];
  operation: WeeklyOperation;
  requestId: string;
  expectedToken: WeeklyToken;
  extinguishedAssignmentId: string | null;
  acceptedAtUtc: number;
  cutoff: Cutoff;
  fields: WeeklyFields;
}

export type WeeklyResult<T, E = string> =
  | { ok: true; value: T }
  | { ok: false; error: E };
type SourceError = 'unsupportedFormat' | 'uncertainTime';
type TransitionError =
  | SourceError
  | 'missingTask'
  | 'staleTask'
  | 'staleWeek'
  | 'invalidInput';

const INITIAL_RANK: WeeklyRank = { m: 0, idM: null, a: 0, idA: null };
const encoder = new TextEncoder();
const MAX_REASON_BYTES = 4096;

const compareBytes = (left: string, right: string): number => {
  if (left === right) return 0;
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
};

export const compareOperations = (
  left: WeeklyOperation | null,
  right: WeeklyOperation | null,
): number => {
  if (!left) return right ? -1 : 0;
  if (!right) return 1;
  return (
    compareBytes(left.clientId, right.clientId) || compareBytes(left.opId, right.opId)
  );
};

export const compareWeeklyRanks = (left: WeeklyRank, right: WeeklyRank): number =>
  left.m - right.m ||
  compareOperations(left.idM, right.idM) ||
  left.a - right.a ||
  compareOperations(left.idA, right.idA);

type PlanningField = Pick<Task, 'weeklyPlanning'>;
const planningOf = (task: PlanningField): WeeklyPlanning | undefined =>
  isKnownWeeklyPlanning(task.weeklyPlanning) ? task.weeklyPlanning : undefined;

export const hasUnsupportedWeeklyFormat = (task: PlanningField): boolean =>
  task.weeklyPlanning?.format !== 1 && task.weeklyPlanning !== undefined;

const openAssignment = (task: Task): Assignment | undefined =>
  task.isDone ? undefined : planningOf(task)?.assignment;

const trustedInterval = ({ nowUtc, interval }: WeeklyTime): WeeklyTime['interval'] =>
  interval &&
  Number.isSafeInteger(nowUtc) &&
  Number.isFinite(interval.lowerUtc) &&
  Number.isFinite(interval.upperUtc) &&
  interval.lowerUtc <= nowUtc &&
  nowUtc <= interval.upperUtc
    ? interval
    : undefined;

const readCutoff = (time: WeeklyTime, endUtc: number): 'before' | 'atOrAfter' => {
  const interval = trustedInterval(time);
  const side = interval && classifyCutoff(interval, endUtc);
  if (side && side !== 'uncertain') return side;
  return time.nowUtc >= endUtc ? 'atOrAfter' : 'before';
};

export const getWeeklyState = (task: Task, time: WeeklyTime): WeeklyState => {
  if (isWontDoTask(task)) return 'cancelled';
  if (isCompletedTask(task)) return 'closed';
  const assignment = openAssignment(task);
  const interval = trustedInterval(time);
  return assignment &&
    interval &&
    interval.lowerUtc >= assignment.startUtc &&
    classifyCutoff(interval, assignment.endUtc) === 'before'
    ? 'planned'
    : 'backlog';
};

const lastReturnFact = (task: Task, side: Cutoff): ReturnFact | undefined => {
  const previous = planningOf(task)?.lastReturn;
  const assignment = openAssignment(task);
  if (
    side !== 'atOrAfter' ||
    !assignment ||
    (previous && previous.endUtc > assignment.endUtc)
  ) {
    return previous;
  }
  const { assignmentId, endUtc, endDate, zone } = assignment;
  return { assignmentId, endUtc, endDate, zone };
};

export const getLastReturn = (
  task: Task,
  time: WeeklyTime,
): (ReturnFact & { reason?: string }) | undefined => {
  const assignment = openAssignment(task);
  const fact = lastReturnFact(
    task,
    assignment ? readCutoff(time, assignment.endUtc) : 'none',
  );
  if (!fact) return undefined;
  const notes = task.weeklyReturnNotes;
  const note =
    notes && Object.hasOwn(notes, fact.assignmentId)
      ? notes[fact.assignmentId]
      : undefined;
  return note ? { ...fact, reason: note.reason } : fact;
};

export const getWeeklyToken = (task: Task, location: Location): WeeklyToken => ({
  taskId: task.id,
  location,
  native: [task.isDone, task.doneOn ?? null, task.wontDoOn ?? null],
  revision: planningOf(task)?.revision ?? null,
  assignmentId: planningOf(task)?.assignment?.assignmentId ?? null,
});

const sourceCutoff = (
  task: Task,
  time: WeeklyTime,
): WeeklyResult<Cutoff, 'uncertainTime'> => {
  const interval = trustedInterval(time);
  if (!interval) return { ok: false, error: 'uncertainTime' };
  const assignment = openAssignment(task);
  const side = assignment ? classifyCutoff(interval, assignment.endUtc) : 'none';
  return side === 'uncertain'
    ? { ok: false, error: 'uncertainTime' }
    : { ok: true, value: side };
};

const carriedFacts = (
  task: Task,
  cutoff: Cutoff,
): Pick<WeeklyPlanning, 'lastReturn' | 'lastAdjustment'> => {
  const lastReturn = lastReturnFact(task, cutoff);
  const lastAdjustment = planningOf(task)?.lastAdjustment;
  return { ...(lastReturn && { lastReturn }), ...(lastAdjustment && { lastAdjustment }) };
};

const nextRevision = (
  task: Task,
  operation: WeeklyOperation,
  kind: Origin['kind'],
  acceptedAtUtc: number,
  cutoff: Cutoff,
): Revision => {
  const current = planningOf(task)?.revision.rank ?? INITIAL_RANK;
  const rank =
    kind === 'auto'
      ? { ...current, a: current.a + 1, idA: operation }
      : { m: current.m + 1, idM: operation, a: 0, idA: null };
  return { rank, origin: operation, acceptedAtUtc, cutoff };
};

export const isValidWeeklyReason = (reason: string): boolean =>
  typeof reason === 'string' &&
  reason.trim().length > 0 &&
  encoder.encode(JSON.stringify(reason)).length <= MAX_REASON_BYTES;

export const isCalendarWeek = (week: WeekBounds): boolean => {
  const { startUtc, endUtc, zone, endDate } = week;
  if (
    !Number.isSafeInteger(startUtc) ||
    !Number.isSafeInteger(endUtc) ||
    startUtc >= endUtc
  ) {
    return false;
  }
  if (!zone || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) return false;
  const endWeekday = new Date(`${endDate}T00:00:00Z`).getUTCDay();
  try {
    // The local date at the cutoff can be on the next weekday after an offset jump.
    return [0, 1, 2, 3, 4, 5, 6].some((days) =>
      deepEqual(
        week,
        getWeekBounds(startUtc, { zone, weekStart: (endWeekday + days) % 7 }),
      ),
    );
  } catch {
    return false;
  }
};

const checkWeek = (week: WeekBounds, time: WeeklyTime): TransitionError | undefined => {
  if (!isCalendarWeek(week)) return 'invalidInput';
  const interval = trustedInterval(time);
  if (!interval) return 'uncertainTime';
  const start = classifyCutoff(interval, week.startUtc);
  const end = classifyCutoff(interval, week.endUtc);
  if (start === 'before' || end === 'atOrAfter') return 'staleWeek';
  return start === 'uncertain' || end === 'uncertain' ? 'uncertainTime' : undefined;
};

const checkIntent = (
  task: Task,
  intent: Intent,
  origin: Origin,
  location: Location,
  cutoff: Cutoff,
): TransitionError | undefined => {
  if (origin.kind === 'auto' && (intent.kind !== 'close' || location !== 'active')) {
    return 'invalidInput';
  }
  if ('reason' in intent && !isValidWeeklyReason(intent.reason)) return 'invalidInput';
  if (intent.kind === 'editDoneOn' && !Number.isSafeInteger(intent.doneOn)) {
    return 'invalidInput';
  }
  const terminal = task.isDone;
  const planned = cutoff === 'before';
  if (intent.kind === 'reopen') {
    return terminal || location !== 'active' ? undefined : 'staleTask';
  }
  if (location !== 'active' || (intent.kind === 'editDoneOn' ? !terminal : terminal)) {
    return 'staleTask';
  }
  if (intent.kind === 'plan') {
    return checkWeek(intent.week, origin.time) ?? (planned ? 'staleTask' : undefined);
  }
  if (
    intent.kind === 'unplan' &&
    (!planned || getWeeklyState(task, origin.time) !== 'planned')
  ) {
    return 'staleTask';
  }
  return undefined;
};

const reopenFields = (
  task: Task,
  cutoff: Cutoff,
  revision: Revision | undefined,
): WeeklyFields => ({
  isDone: false,
  doneOn: null,
  wontDoOn: null,
  ...(revision && {
    weeklyPlanning: { format: 1, revision, ...carriedFacts(task, cutoff) },
  }),
});

const transitionFields = (
  task: Task,
  intent: Intent,
  origin: Origin,
  cutoff: Cutoff,
): WeeklyFields => {
  const { kind, operation } = origin;
  const { nowUtc } = origin.time;
  if (intent.kind === 'editDoneOn') {
    const planning = planningOf(task);
    return {
      isDone: true,
      doneOn: intent.doneOn,
      wontDoOn: isWontDoTask(task) ? intent.doneOn : null,
      ...(planning && { weeklyPlanning: planning }),
    };
  }
  const revision = nextRevision(task, operation, kind, nowUtc, cutoff);
  if (intent.kind === 'reopen') return reopenFields(task, cutoff, revision);
  const reason =
    'reason' in intent
      ? { transitionId: operation.opId, reason: intent.reason }
      : undefined;
  const isDone = intent.kind === 'close' || intent.kind === 'cancel';
  return {
    isDone,
    doneOn: isDone ? nowUtc : null,
    wontDoOn: intent.kind === 'cancel' ? nowUtc : null,
    weeklyPlanning: {
      format: 1,
      revision,
      ...carriedFacts(task, cutoff),
      ...(intent.kind === 'plan' && {
        assignment: { ...intent.week, assignmentId: operation.opId },
      }),
      ...(intent.kind === 'cancel' && { cancellation: reason }),
      ...(intent.kind === 'unplan' && { lastAdjustment: reason }),
    },
  };
};

export const prepareWeeklyTransition = (
  task: Task | undefined,
  intent: Intent,
  origin: Origin,
  location: Location = 'active',
): WeeklyResult<AcceptedChange, TransitionError> => {
  if (!task) return { ok: false, error: 'missingTask' };
  if (hasUnsupportedWeeklyFormat(task)) {
    return { ok: false, error: 'unsupportedFormat' };
  }
  const { expectedToken, operation, requestId, kind, time } = origin;
  if (!deepEqual(getWeeklyToken(task, location), expectedToken))
    return { ok: false, error: 'staleTask' };
  if (!operation.clientId || !operation.opId || !requestId)
    return { ok: false, error: 'invalidInput' };
  const cutoff = sourceCutoff(task, time);
  if ('error' in cutoff) return cutoff;
  const error = checkIntent(task, intent, origin, location, cutoff.value);
  if (error) return { ok: false, error };
  return {
    ok: true,
    value: {
      taskId: task.id,
      kind: intent.kind,
      origin: kind,
      operation,
      requestId,
      expectedToken,
      extinguishedAssignmentId:
        intent.kind === 'editDoneOn' ? null : expectedToken.assignmentId,
      acceptedAtUtc: time.nowUtc,
      cutoff: cutoff.value,
      fields: transitionFields(task, intent, origin, cutoff.value),
    },
  };
};

export const prepareWeeklyRestore = (
  task: Task,
  time: WeeklyTime,
  operation?: WeeklyOperation,
): WeeklyResult<Task, SourceError> => {
  if (hasUnsupportedWeeklyFormat(task)) return { ok: false, error: 'unsupportedFormat' };
  const cutoff = sourceCutoff(task, time);
  if ('error' in cutoff) return cutoff;
  // A preview keeps the stored revision. An originated restore uses its real op ID.
  const revision = operation
    ? nextRevision(task, operation, 'manual', time.nowUtc, cutoff.value)
    : planningOf(task)?.revision;
  const { isDone, weeklyPlanning } = reopenFields(task, cutoff.value, revision);
  const reopened = { ...task, isDone, ...(weeklyPlanning && { weeklyPlanning }) };
  delete reopened.doneOn;
  delete reopened.wontDoOn;
  return { ok: true, value: reopened };
};
