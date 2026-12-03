import { restoreTaskFingerprint as fingerprint } from './weekly-restore-fingerprint';
import { deepEqual } from '@sp/sync-core';
import type { Task, TaskArchive, TaskWithSubTasks } from '../task.model';
import {
  hasUnsupportedWeeklyFormat,
  prepareWeeklyRestore,
  type WeeklyOperation,
  type WeeklyResult,
  type WeeklyTime,
} from './weekly-task-state';

const locations = ['active', 'young', 'old'] as const;
type Location = (typeof locations)[number];
type Layers<T> = Record<Location, T>;
type Snapshots = Layers<{ state: TaskArchive; ids: ReadonlySet<string> }>;
type Copies = Layers<Task | undefined>;
type Fingerprints = Layers<string | null>;

interface Participant {
  task: Task;
  expected: Fingerprints;
}

export interface RestorePlan {
  rootId: string;
  participants: readonly Participant[];
  token: string;
  requestId?: string;
}

type Keep = { kind: 'keep' };
type ActiveChange = Keep | { kind: 'set'; task: Task };
type ArchiveChange = Keep | { kind: 'remove'; expectedFingerprint: string };
interface ParticipantApplication {
  status: 'applied' | 'alreadyApplied' | 'superseded' | 'unresolved';
  active: ActiveChange;
  young: ArchiveChange;
  old: ArchiveChange;
}

type ArchivePart = 'young' | 'old';
type ArchiveInput = { listed: boolean; fingerprint: string | null };

export interface RestoreApplication {
  rootId: string;
  byId: Record<string, ParticipantApplication>;
  archiveInputs: Record<string, Record<ArchivePart, ArchiveInput>>;
}

export const getRestoredTaskIds = ({ byId }: RestoreApplication): string[] =>
  Object.entries(byId).flatMap(([id, { active }]) => (active.kind === 'set' ? [id] : []));

type RestoreError =
  | 'missingTask'
  | 'incompleteSnapshot'
  | 'ambiguousRestore'
  | 'uncertainTime'
  | 'unsupportedFormat';

const keep: Keep = { kind: 'keep' };

const unchanged = (status: 'superseded' | 'unresolved'): ParticipantApplication => ({
  status,
  active: keep,
  young: keep,
  old: keep,
});

const index = (state: TaskArchive): Snapshots[Location] => ({
  state,
  ids: new Set(state.ids),
});
const snapshots = (
  active: TaskArchive,
  young: TaskArchive,
  old: TaskArchive,
): Snapshots => ({ active: index(active), young: index(young), old: index(old) });

const entity = ({ state }: Snapshots[Location], id: string): Task | undefined =>
  Object.hasOwn(state.entities, id) ? state.entities[id] : undefined;

const getCopies = (all: Snapshots, id: string): Copies | undefined => {
  const active = entity(all.active, id);
  const young = entity(all.young, id);
  const old = entity(all.old, id);
  const copies = { active, young, old };
  return locations.every((location) => {
    const task = copies[location];
    return (
      all[location].ids.has(id) === (task !== undefined) && (!task || task.id === id)
    );
  })
    ? copies
    : undefined;
};

const archiveInput = (part: Snapshots[Location], id: string): ArchiveInput => ({
  listed: part.ids.has(id),
  fingerprint: fingerprint(entity(part, id)),
});

export const archiveMatchesRestoreInput = (
  tasks: TaskArchive,
  application: RestoreApplication,
  part: ArchivePart,
): boolean => {
  const layer = index(tasks);
  return Object.entries(application.archiveInputs).every(([id, inputs]) => {
    const result = application.byId[id];
    if (result.status === 'unresolved') return true;
    const observed = archiveInput(layer, id);
    const expected = inputs[part];
    const change = result[part];
    const expectedFingerprint =
      change.kind === 'remove' ? change.expectedFingerprint : expected.fingerprint;
    return (
      observed.listed === expected.listed && observed.fingerprint === expectedFingerprint
    );
  });
};

const sameTask = (left: Task | undefined, right: Task | undefined): boolean =>
  deepEqual(left, right) || fingerprint(left) === fingerprint(right);

type Placement = Pick<
  Task,
  'parentId' | 'projectId' | 'tagIds' | 'dueDay' | 'dueWithTime'
>;

const placement = ({
  parentId,
  projectId,
  tagIds,
  dueDay,
  dueWithTime,
}: Task): Placement => ({
  parentId,
  projectId,
  tagIds,
  dueDay,
  dueWithTime,
});

export const matchesRestoreProjection = (
  plan: RestorePlan,
  application: RestoreApplication,
  active: TaskArchive,
  young: TaskArchive,
  old: TaskArchive,
): boolean => {
  const all = snapshots(active, young, old);
  return plan.participants.every(({ task }) => {
    const id = task.id;
    const result = application.byId[id];
    const copies = getCopies(all, id);
    if (
      !copies?.active ||
      (result.status !== 'applied' && result.status !== 'alreadyApplied')
    )
      return false;
    const activeMatches =
      result.active.kind === 'set'
        ? sameTask(copies.active, result.active.task)
        : deepEqual(placement(copies.active), placement(task));
    if (!activeMatches) return false;
    return (['young', 'old'] as const).every((part) => {
      const origin = application.archiveInputs[id][part];
      const { ids, state } = all[part];
      if (result[part].kind === 'remove' || !origin.listed) {
        return !ids.has(id) && !Object.hasOwn(state.entities, id);
      }
      return ids.has(id) && matches(copies[part], origin.fingerprint);
    });
  });
};

const primary = ({ active, young, old }: Copies): Task | undefined =>
  active ?? young ?? old;

const agree = (copies: Copies, source: Task): boolean =>
  locations.every((location) => !copies[location] || sameTask(copies[location], source));

const matches = (task: Task | undefined, expected: string | null): boolean =>
  fingerprint(task) === expected;

const participant = (task: Task, { active, young, old }: Copies): Participant => ({
  task,
  expected: {
    active: fingerprint(active),
    young: fingerprint(young),
    old: fingerprint(old),
  },
});

const hasReparented = (source: Task, rootId: string, all: Snapshots): boolean => {
  const parentId = source.parentId;
  if (!parentId || parentId === rootId || parentId === source.id) return false;
  const copies = getCopies(all, parentId);
  const parent = copies && primary(copies);
  return !!parent?.subTaskIds.includes(source.id);
};

interface ChildSelection {
  children: readonly Participant[];
  linkedIds: readonly string[];
}

const selectChildren = (
  root: Task,
  all: Snapshots,
): WeeklyResult<ChildSelection, RestoreError> => {
  const declared = new Set(root.subTaskIds);
  if (declared.size !== root.subTaskIds.length || declared.has(root.id)) {
    return { ok: false, error: 'ambiguousRestore' };
  }

  const reverseLinked = new Set<string>();
  for (const location of locations) {
    for (const task of Object.values(all[location].state.entities)) {
      if (task?.parentId === root.id && !declared.has(task.id))
        reverseLinked.add(task.id);
    }
  }

  const children: Participant[] = [];
  const linkedIds: string[] = [];
  for (const id of [...declared, ...[...reverseLinked].sort()]) {
    const copies = getCopies(all, id);
    const source = copies && primary(copies);
    if (
      !copies ||
      !source ||
      id === root.id ||
      (copies.young && copies.old && !sameTask(copies.young, copies.old))
    ) {
      return { ok: false, error: 'ambiguousRestore' };
    }
    if (hasReparented(source, root.id, all)) continue;
    if (
      source.parentId !== root.id ||
      (!declared.has(id) && !copies.active) ||
      !agree(copies, source)
    ) {
      return { ok: false, error: 'ambiguousRestore' };
    }
    if (hasUnsupportedWeeklyFormat(source)) {
      return { ok: false, error: 'unsupportedFormat' };
    }
    children.push(participant(source, copies));
    linkedIds.push(id);
  }

  return { ok: true, value: { children, linkedIds } };
};

export const planRestore = (
  rootId: string,
  active: TaskArchive | undefined,
  young: TaskArchive | undefined,
  old: TaskArchive | undefined,
  time: WeeklyTime,
  operation?: WeeklyOperation,
): WeeklyResult<RestorePlan, RestoreError> => {
  if (!active || !young || !old) return { ok: false, error: 'incompleteSnapshot' };
  const all = snapshots(active, young, old);
  const copies = getCopies(all, rootId);
  if (!copies) return { ok: false, error: 'ambiguousRestore' };
  const root = copies.young ?? copies.old;
  if (!root) return { ok: false, error: 'missingTask' };
  if (!agree(copies, root)) return { ok: false, error: 'ambiguousRestore' };

  const reopening = prepareWeeklyRestore(root, time);
  if (!reopening.ok) return reopening;
  const selection = selectChildren(root, all);
  if (!selection.ok) return selection;
  const { children, linkedIds } = selection.value;
  const rootTask = { ...reopening.value, subTaskIds: [...linkedIds] };
  const rootEntry = participant(rootTask, copies);
  const participants = [...children, rootEntry].sort((a, b) => {
    if (a.task.id === b.task.id) return 0;
    return a.task.id < b.task.id ? -1 : 1;
  });
  const token = JSON.stringify([
    rootId,
    participants.map(({ task, expected }) => [task.id, expected, fingerprint(task)]),
  ]);

  if (operation) {
    const originated = prepareWeeklyRestore(root, time, operation);
    if (!originated.ok) return originated;
    rootEntry.task = { ...originated.value, subTaskIds: rootTask.subTaskIds };
  }
  return { ok: true, value: { rootId, participants, token } };
};

const removeCopy = (task: Task | undefined, expected: string | null): ArchiveChange =>
  task && expected !== null ? { kind: 'remove', expectedFingerprint: expected } : keep;

const archivesMatch = (copies: Copies, expected: Fingerprints): boolean =>
  (!copies.young || matches(copies.young, expected.young)) &&
  (!copies.old || matches(copies.old, expected.old));

const hasArchiveCopy = ({ young, old }: Copies): boolean => !!(young || old);

const applyParticipant = (
  copies: Copies,
  entry: Participant,
  result: Task,
  priorResult: boolean,
): ParticipantApplication => {
  const { active, young, old } = copies;
  if (!archivesMatch(copies, entry.expected)) return unchanged('unresolved');
  if (active && !priorResult && !matches(active, entry.expected.active))
    return unchanged('unresolved');
  if (!active && (entry.expected.active !== null || !hasArchiveCopy(copies)))
    return unchanged('unresolved');

  const activeChange: ActiveChange = sameTask(active, result)
    ? keep
    : { kind: 'set', task: result };
  const changed = activeChange.kind === 'set' || hasArchiveCopy(copies);
  return {
    status: changed ? 'applied' : 'alreadyApplied',
    active: activeChange,
    young: removeCopy(young, entry.expected.young),
    old: removeCopy(old, entry.expected.old),
  };
};

const applyChild = (
  all: Snapshots,
  rootId: string,
  entry: Participant,
): ParticipantApplication => {
  const copies = getCopies(all, entry.task.id);
  if (!copies || (copies.young && copies.old && !sameTask(copies.young, copies.old))) {
    return unchanged('unresolved');
  }
  const task = primary(copies);
  if (task && hasReparented(task, rootId, all)) return unchanged('superseded');
  return applyParticipant(copies, entry, entry.task, sameTask(copies.active, entry.task));
};

const matchesPriorRoot = (active: Task | undefined, planned: Task): boolean => {
  if (!active) return false;
  const present = new Set(active.subTaskIds);
  const orderedSubset = planned.subTaskIds.filter((id) => present.has(id));
  return sameTask(active, { ...planned, subTaskIds: orderedSubset });
};

export interface ArchiveRootChange {
  before: TaskWithSubTasks;
  after: TaskWithSubTasks;
  removedChildren: readonly string[];
}

const verifyArchiveRootChange = (
  entry: Participant,
  copies: Copies,
  change: ArchiveRootChange | undefined,
  children: ReadonlyMap<string, ParticipantApplication>,
): Participant => {
  if (
    !change ||
    change.removedChildren.some((id) => children.get(id)?.status !== 'superseded')
  ) {
    return entry;
  }
  const { before, after, removedChildren } = change;
  const removed = new Set(removedChildren);
  const narrowed = {
    ...before,
    subTaskIds: before.subTaskIds.filter((id) => !removed.has(id)),
    subTasks: before.subTasks.filter(({ id }) => !removed.has(id)),
  };
  const afterFingerprint = fingerprint(after);
  if (!matches(narrowed, afterFingerprint)) {
    return entry;
  }
  const expected = { ...entry.expected };
  for (const part of ['young', 'old'] as const) {
    if (matches(before, expected[part]) && matches(copies[part], afterFingerprint)) {
      expected[part] = afterFingerprint;
    }
  }
  return { ...entry, expected };
};

export const applyAcceptedRestore = (
  plan: RestorePlan,
  active: TaskArchive,
  young: TaskArchive,
  old: TaskArchive,
  archiveRootChange?: ArchiveRootChange,
): RestoreApplication => {
  const all = snapshots(active, young, old);
  const byId = new Map<string, ParticipantApplication>();
  const rootEntry = plan.participants.find(({ task }) => task.id === plan.rootId);
  const copies = getCopies(all, plan.rootId);

  for (const entry of plan.participants) {
    if (entry.task.id !== plan.rootId)
      byId.set(entry.task.id, applyChild(all, plan.rootId, entry));
  }

  if (rootEntry) {
    const linkedIds = rootEntry.task.subTaskIds.filter((id) => {
      const result = byId.get(id);
      if (result?.status === 'superseded') return false;
      if (result?.status === 'unresolved')
        return entity(all.active, id)?.parentId === plan.rootId;
      return true;
    });
    const root = copies
      ? applyParticipant(
          copies,
          verifyArchiveRootChange(rootEntry, copies, archiveRootChange, byId),
          { ...rootEntry.task, subTaskIds: linkedIds },
          matchesPriorRoot(copies.active, rootEntry.task),
        )
      : unchanged('unresolved');
    byId.set(plan.rootId, root);

    // Keep the entire child in place if its planned parent could not be restored.
    if (root.status === 'unresolved' && !copies?.active) {
      for (const [id, result] of byId) {
        if (result.status === 'applied') byId.set(id, unchanged('unresolved'));
      }
    }
  }
  const archiveInputs = Object.fromEntries(
    [...byId.keys()].map((id) => [
      id,
      { young: archiveInput(all.young, id), old: archiveInput(all.old, id) },
    ]),
  );
  return { rootId: plan.rootId, byId: Object.fromEntries(byId), archiveInputs };
};
