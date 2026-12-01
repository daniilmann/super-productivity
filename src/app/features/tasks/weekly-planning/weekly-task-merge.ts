import { deepEqual } from '@sp/sync-core';
import type { LwwUpdateMode } from '../../../op-log/core/operation.types';
import type { Task } from '../task.model';
import {
  compareOperations,
  compareWeeklyRanks,
  hasUnsupportedWeeklyFormat,
  type WeeklyOperation,
  type WeeklyPlanning,
  type WeeklyRank,
  type WeeklyResult,
  type WeeklyReturnNotes,
} from './weekly-task-state';

const lifecycleKeys = [
  'isDone',
  'doneOn',
  'wontDoOn',
  'projectId',
  'parentId',
  'weeklyPlanning',
] as const satisfies readonly (keyof Task)[];

const lifecycle = (task: Task): Pick<Task, (typeof lifecycleKeys)[number]> => ({
  isDone: task.isDone,
  doneOn: task.doneOn ?? undefined,
  wontDoOn: task.wontDoOn ?? undefined,
  projectId: task.projectId,
  parentId: task.parentId,
  weeklyPlanning: task.weeklyPlanning,
});

const touchesWeeklyLifecycle = (changes: Partial<Task>): boolean =>
  lifecycleKeys.some((key) => Object.hasOwn(changes, key));

export const blocksUnsupportedWeeklyUpdate = (
  task: Task,
  changes: Partial<Task>,
): boolean => hasUnsupportedWeeklyFormat(task) && touchesWeeklyLifecycle(changes);

type MergeError = 'unsupportedFormat' | 'incompleteLifecycle' | 'rankConflict';
type MergeResult<T> = WeeklyResult<T, MergeError>;

const rankOf = (planning: Partial<WeeklyPlanning> | undefined): WeeklyRank | undefined =>
  planning?.revision?.rank;

const chooseLifecycle = (known: Task, candidate: Task): MergeResult<Task> => {
  const knownRank = rankOf(known.weeklyPlanning);
  const candidateRank = rankOf(candidate.weeklyPlanning);
  if (
    (known.weeklyPlanning && !knownRank) ||
    (candidate.weeklyPlanning && !candidateRank)
  ) {
    return { ok: false, error: 'incompleteLifecycle' };
  }
  if (!candidateRank) return { ok: true, value: known };
  if (!knownRank) return { ok: true, value: candidate };

  const order = compareWeeklyRanks(candidateRank, knownRank);
  if (order === 0 && !deepEqual(lifecycle(known), lifecycle(candidate))) {
    return { ok: false, error: 'rankConflict' };
  }
  return { ok: true, value: order > 0 ? candidate : known };
};

const mergeNotes = (
  ...sources: (WeeklyReturnNotes | undefined)[]
): WeeklyReturnNotes | undefined => {
  if (sources.every((notes) => notes === undefined)) return undefined;
  const result = new Map<string, WeeklyReturnNotes[string]>();
  for (const notes of sources) {
    for (const [assignmentId, candidate] of Object.entries(notes ?? {})) {
      const current = result.get(assignmentId);
      if (current) {
        const order =
          compareOperations(candidate.revision, current.revision) ||
          compareOperations(
            { ...candidate.revision, opId: candidate.noteId },
            { ...current.revision, opId: current.noteId },
          );
        if (order <= 0) continue;
      }
      result.set(assignmentId, candidate);
    }
  }
  return Object.fromEntries(result);
};

type IndependentField = 'title' | 'priority';
type FieldValue<K extends IndependentField> = {
  value: Task[K];
  origin: WeeklyOperation | null;
};

const fieldValue = <K extends IndependentField>(task: Task, field: K): FieldValue<K> => ({
  value: task[field],
  origin: task.weeklyFieldOrigins?.[field] ?? null,
});

const chooseField = <K extends IndependentField>(
  field: K,
  current: FieldValue<K>,
  candidate: Partial<Task>,
  allowLegacyValue: boolean,
  allowOmittedPriority: boolean,
): FieldValue<K> => {
  const origin = candidate.weeklyFieldOrigins?.[field] ?? null;
  const value = candidate[field];
  if (origin && compareOperations(origin, current.origin) > 0) {
    if (
      value !== undefined ||
      (field === 'priority' && (allowOmittedPriority || Object.hasOwn(candidate, field)))
    ) {
      return { value: value as Task[K], origin };
    }
  }
  if (allowLegacyValue && !origin && !current.origin && value !== undefined) {
    return { value, origin: null };
  }
  return current;
};

const mergeIndependentFields = (
  base: Task,
  local: Task,
  incoming: Partial<Task>,
  allowLegacyValue: boolean,
  allowOmittedPriority: boolean,
): Pick<Task, IndependentField | 'weeklyFieldOrigins'> => {
  const title = chooseField(
    'title',
    chooseField('title', fieldValue(base, 'title'), local, true, true),
    incoming,
    allowLegacyValue,
    allowOmittedPriority,
  );
  const priority = chooseField(
    'priority',
    chooseField('priority', fieldValue(base, 'priority'), local, true, true),
    incoming,
    allowLegacyValue,
    allowOmittedPriority,
  );
  return {
    title: title.value,
    priority: priority.value,
    weeklyFieldOrigins:
      title.origin || priority.origin
        ? {
            ...(title.origin && { title: title.origin }),
            ...(priority.origin && { priority: priority.origin }),
          }
        : undefined,
  };
};

type CapturedGroups = ReturnType<typeof lifecycle> &
  ReturnType<typeof mergeIndependentFields> &
  Pick<Task, 'weeklyReturnNotes'>;

export const mergeCapturedWeeklyGroups = (
  base: Task,
  local: Task,
  incoming: Partial<Task>,
  mode: LwwUpdateMode = 'replace',
): MergeResult<CapturedGroups> => {
  if ([base, local, incoming].some(hasUnsupportedWeeklyFormat)) {
    return { ok: false, error: 'unsupportedFormat' };
  }
  const known = chooseLifecycle(base, local);
  if (!known.ok) return known;

  const { isDone, doneOn, wontDoOn, weeklyPlanning } = incoming;
  let winner = known;
  if (weeklyPlanning) {
    if (typeof isDone !== 'boolean') {
      return { ok: false, error: 'incompleteLifecycle' };
    }
    // Timestamps belong to the captured branch. Never inherit them from the receiver.
    const candidate: Task = {
      ...known.value,
      projectId: incoming.projectId ?? known.value.projectId,
      parentId:
        mode === 'replace' || Object.hasOwn(incoming, 'parentId')
          ? incoming.parentId
          : known.value.parentId,
      isDone,
      doneOn,
      wontDoOn,
      weeklyPlanning,
    };
    const selected = chooseLifecycle(known.value, candidate);
    if (!selected.ok) return selected;
    winner = selected;
  }
  return {
    ok: true,
    value: {
      ...lifecycle(winner.value),
      ...mergeIndependentFields(base, local, incoming, false, mode === 'replace'),
      weeklyReturnNotes: mergeNotes(
        base.weeklyReturnNotes,
        base === local ? undefined : local.weeklyReturnNotes,
        incoming.weeklyReturnNotes,
      ),
    },
  };
};

const hasWeeklyGroups = (task: Partial<Task>): boolean =>
  task.weeklyPlanning !== undefined ||
  task.weeklyReturnNotes !== undefined ||
  task.weeklyFieldOrigins !== undefined;

const applyWeeklyFields = (
  current: Task,
  changes: Partial<Task>,
  groups: Partial<Task>,
): Partial<Task> => {
  const data = { ...changes, ...groups };
  // A root that was already a root needs no synthesized parent clear.
  if (data.parentId === undefined && !Object.hasOwn(current, 'parentId')) {
    delete data.parentId;
  }
  return data;
};

/** Reconcile the captured groups before the existing TASK adapter applies the row. */
export const mergeWeeklyTaskLww = (
  current: Task,
  changes: Partial<Task>,
  mode: LwwUpdateMode | undefined,
): MergeResult<Partial<Task>> => {
  if (!hasWeeklyGroups(current) && !hasWeeklyGroups(changes)) {
    return { ok: true, value: changes };
  }

  const replace = mode === 'replace';
  const unsupported =
    hasUnsupportedWeeklyFormat(current) || hasUnsupportedWeeklyFormat(changes);

  if (unsupported) {
    const ordinary = { title: changes.title, priority: changes.priority };
    return {
      ok: true,
      value: applyWeeklyFields(current, changes, {
        ...lifecycle(current),
        doneOn: current.doneOn,
        wontDoOn: current.wontDoOn,
        title: chooseField('title', fieldValue(current, 'title'), ordinary, true, false)
          .value,
        priority: chooseField(
          'priority',
          fieldValue(current, 'priority'),
          ordinary,
          true,
          false,
        ).value,
        weeklyFieldOrigins: current.weeklyFieldOrigins,
        weeklyReturnNotes: current.weeklyReturnNotes,
      }),
    };
  }

  if (changes.weeklyPlanning) {
    const merged = mergeCapturedWeeklyGroups(current, current, changes, mode ?? 'patch');
    return merged.ok
      ? { ok: true, value: applyWeeklyFields(current, changes, merged.value) }
      : merged;
  }

  // Older writers carry no captured lifecycle. Explicit placement patches
  // still use the native relationship reconciliation.
  const preserveLifecycle =
    current.weeklyPlanning &&
    (replace ||
      ['weeklyPlanning', 'isDone', 'doneOn', 'wontDoOn'].some((key) =>
        Object.hasOwn(changes, key),
      ));
  const fields = mergeIndependentFields(
    current,
    current,
    changes,
    !replace && !touchesWeeklyLifecycle(changes),
    replace,
  );
  return {
    ok: true,
    value: applyWeeklyFields(current, changes, {
      ...fields,
      ...(preserveLifecycle && lifecycle(current)),
      weeklyReturnNotes: mergeNotes(current.weeklyReturnNotes, changes.weeklyReturnNotes),
    }),
  };
};
