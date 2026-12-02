import type {
  WeeklyTaskOverview,
  WeeklyTaskOverviewAction,
  WeeklyTaskOverviewQuery,
  WeeklyTaskOverviewRow,
  WeeklyTaskOverviewState,
  WeeklyTaskReason,
  WeeklyTaskRestorePreview,
  WeeklyTaskReturn,
  WeeklyTaskTimeStatus,
  WeeklyTaskWriteAvailability,
} from '@super-productivity/plugin-api';
import type { Task, TaskArchive, TaskPriority, TaskState } from '../task.model';
import { getTaskPriority } from '../task-priority.const';
import { classifyCutoff, getProductWeek } from './week-calendar';
import { applyAcceptedRestore, planRestore } from './weekly-restore-plan';
import {
  getLastReturn,
  getWeeklyState,
  getWeeklyToken,
  hasUnsupportedWeeklyFormat,
  isKnownWeeklyPlanning,
  type WeeklyOperation,
  type WeeklyTime,
} from './weekly-task-state';
import type { WeeklyOverviewTokenEncoder } from './weekly-overview-token';

export interface WeeklyOverviewSources {
  active: Pick<TaskState, 'ids' | 'entities' | 'isDataLoaded'>;
  young: TaskArchive | undefined;
  old: TaskArchive | undefined;
  archiveReadUnderLock: boolean;
  time: WeeklyTime;
}

type Location = keyof WeeklyTaskOverview['completeness'];

const stateActions: Record<WeeklyTaskOverviewState, readonly WeeklyTaskOverviewAction[]> =
  {
    backlog: ['plan', 'close', 'cancel'],
    planned: ['unplan', 'close', 'cancel'],
    closed: ['reopen'],
    cancelled: ['reopen'],
  };

export const getWeeklyOverviewTime = (interval: WeeklyTime['interval']): WeeklyTime =>
  interval
    ? {
        nowUtc:
          interval.lowerUtc + Math.floor((interval.upperUtc - interval.lowerUtc) / 2),
        interval,
      }
    : { nowUtc: Date.now() };

const projectReason = (fact: WeeklyTaskReason | undefined): WeeklyTaskReason | null =>
  fact ? { transitionId: fact.transitionId, reason: fact.reason } : null;

export const projectReturn = (task: Task, time: WeeklyTime): WeeklyTaskReturn | null => {
  const fact = getLastReturn(task, time);
  if (!fact) return null;
  const { assignmentId, endDate, endUtc, zone, reason } = fact;
  const planning = task.weeklyPlanning;
  const confirmed =
    (isKnownWeeklyPlanning(planning) &&
      planning.lastReturn?.assignmentId === assignmentId) ||
    (time.interval && classifyCutoff(time.interval, endUtc) === 'atOrAfter');
  return {
    assignmentId,
    endDate,
    endUtc,
    zone,
    certainty: confirmed ? 'confirmed' : 'provisional',
    ...(confirmed && reason !== undefined ? { reason } : {}),
  };
};

const operationFields = (
  operation: WeeklyOperation | null | undefined,
): readonly [string, string] | null =>
  operation ? [operation.clientId, operation.opId] : null;

export const encodeLifecycle = (
  encode: WeeklyOverviewTokenEncoder,
  { taskId, location, native, revision, assignmentId }: ReturnType<typeof getWeeklyToken>,
): Promise<string> => {
  return encode(
    'lifecycle',
    taskId,
    location,
    native,
    assignmentId,
    revision
      ? [
          revision.rank.m,
          operationFields(revision.rank.idM),
          revision.rank.a,
          operationFields(revision.rank.idA),
          operationFields(revision.origin),
          revision.acceptedAtUtc,
          revision.cutoff,
        ]
      : null,
  );
};

export const getPriorityTokenFields = (
  task: Task,
  location: Location,
): readonly [
  string,
  Location,
  TaskPriority | null,
  ReturnType<typeof operationFields>,
  number,
] => {
  const origin = task.weeklyFieldOrigins?.priority;
  return [
    task.id,
    location,
    getTaskPriority(task.priority),
    operationFields(origin),
    origin?.generation ?? 0,
  ];
};

const getWriteAvailability = (
  writeEnabled: boolean,
  completeness: WeeklyTaskOverview['completeness'],
  timeStatus: WeeklyTaskTimeStatus,
): WeeklyTaskWriteAvailability => {
  if (!writeEnabled) return { available: false, reason: 'writeDisabled' };
  if (!completeness.active || !completeness.young || !completeness.old) {
    return { available: false, reason: 'incompleteSnapshot' };
  }
  if (timeStatus !== 'confirmed') return { available: false, reason: 'uncertainTime' };
  return { available: true };
};

export const rowWriteAvailability = (
  task: Task,
  { interval }: WeeklyTime,
  availability: WeeklyTaskWriteAvailability,
): WeeklyTaskWriteAvailability => {
  if (hasUnsupportedWeeklyFormat(task)) {
    return { available: false, reason: 'unsupportedFormat' };
  }
  const planning = task.weeklyPlanning;
  if (
    availability.available &&
    interval &&
    !task.isDone &&
    isKnownWeeklyPlanning(planning)
  ) {
    const assignment = planning.assignment;
    if (assignment && classifyCutoff(interval, assignment.endUtc) === 'uncertain') {
      return { available: false, reason: 'uncertainTime' };
    }
  }
  return availability;
};

const projectRow = async (
  task: Task,
  location: Location,
  time: WeeklyTime,
  availability: WeeklyTaskWriteAvailability,
  encode: WeeklyOverviewTokenEncoder,
): Promise<WeeklyTaskOverviewRow> => {
  const state = getWeeklyState(task, time);
  const planning = isKnownWeeklyPlanning(task.weeklyPlanning)
    ? task.weeklyPlanning
    : undefined;
  const priorityFields = getPriorityTokenFields(task, location);
  const [, , priority] = priorityFields;
  const lastReturn = projectReturn(task, time);
  const writeAvailability = rowWriteAvailability(task, time, availability);
  const [lifecycleToken, priorityToken] = await Promise.all([
    encodeLifecycle(encode, getWeeklyToken(task, location)),
    encode('priority', ...priorityFields),
  ]);
  const availableActions: WeeklyTaskOverviewAction[] = [];
  if (writeAvailability.available) {
    if (location === 'active') {
      availableActions.push(...stateActions[state], 'setPriority');
    } else {
      availableActions.push('reopen');
    }
    if (lastReturn?.certainty === 'confirmed') availableActions.push('setReturnReason');
  }
  return {
    taskId: task.id,
    source: location === 'active' ? 'active' : 'archive',
    state,
    deadlineDay: task.deadlineDay ?? null,
    deadlineWithTime: task.deadlineWithTime ?? null,
    priority,
    cancellation: projectReason(
      state === 'cancelled' ? planning?.cancellation : undefined,
    ),
    lastReturn,
    lastAdjustment: projectReason(planning?.lastAdjustment),
    lifecycleToken,
    priorityToken,
    writeAvailability,
    availableActions,
  };
};

const previewRestore = async (
  rootId: string,
  { active, young, old, archiveReadUnderLock, time }: WeeklyOverviewSources,
  encode: WeeklyOverviewTokenEncoder,
): Promise<WeeklyTaskRestorePreview> => {
  if (!archiveReadUnderLock || !active.isDataLoaded || !young || !old)
    return { ok: false, error: 'incompleteSnapshot' };
  const result = planRestore(rootId, active, young, old, time);
  if (!result.ok) return result;
  const { participants, token } = result.value;
  const { byId } = applyAcceptedRestore(result.value, active, young, old);
  return {
    ok: true,
    value: {
      rootId,
      participantIds: participants.map(({ task }) => task.id),
      participants: participants.map(({ task }) => {
        const change = byId[task.id];
        const projected = change.active.kind === 'set' ? change.active.task : task;
        return {
          taskId: projected.id,
          parentId: projected.parentId ?? null,
          state: getWeeklyState(projected, time),
          lastReturn: projectReturn(projected, time),
          active: change.active.kind,
          young: change.young.kind,
          old: change.old.kind,
        };
      }),
      token: await encode('restore', token),
    },
  };
};

export const projectWeeklyOverview = async (
  sources: WeeklyOverviewSources,
  query: WeeklyTaskOverviewQuery,
  writeEnabled: boolean,
  encode: WeeklyOverviewTokenEncoder,
): Promise<WeeklyTaskOverview> => {
  const { active, young, old, time } = sources;
  const week = getProductWeek(time.nowUtc);
  const { interval } = time;
  let timeStatus: WeeklyTaskTimeStatus = 'localEstimate';
  if (interval) {
    timeStatus =
      classifyCutoff(interval, week.startUtc) === 'atOrAfter' &&
      classifyCutoff(interval, week.endUtc) === 'before'
        ? 'confirmed'
        : 'crossesWeekBoundary';
  }
  const completeness = { active: active.isDataLoaded, young: !!young, old: !!old };
  const writeAvailability = getWriteAvailability(writeEnabled, completeness, timeStatus);
  const rows = new Map<string, Promise<WeeklyTaskOverviewRow>>();
  const locations = { active, young, old };
  for (const location of ['active', 'young', 'old'] as const) {
    const layer = locations[location];
    if (!layer) continue;
    for (const id of layer.ids) {
      if (rows.has(id) || !Object.hasOwn(layer.entities, id)) continue;
      const task = layer.entities[id];
      if (task?.id === id)
        rows.set(id, projectRow(task, location, time, writeAvailability, encode));
    }
  }
  const [projectedRows, restorePreview] = await Promise.all([
    Promise.all(rows.values()),
    query.restoreTaskId !== undefined
      ? previewRestore(query.restoreTaskId, sources, encode)
      : undefined,
  ]);
  return {
    version: 1,
    week,
    timeStatus,
    completeness,
    writeAvailability,
    rows: projectedRows,
    ...(restorePreview ? { restorePreview } : {}),
  };
};
