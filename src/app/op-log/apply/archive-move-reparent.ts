import { createIs } from 'typia';
import type { Action } from '@ngrx/store';
import type { Task, TaskWithSubTasks } from '../../features/tasks/task.model';
import { TASK_FEATURE_NAME } from '../../features/tasks/store/task.reducer';
import { TaskSharedActions } from '../../root-store/meta/task-shared.actions';
import { collectTaskAndSubTaskIds } from '../../root-store/meta/task-shared-meta-reducers/task-shared-helpers';
import type { RootState } from '../../root-store/root-state';
import {
  ActionType,
  extractActionPayload,
  type Operation,
} from '../core/operation.types';

export type ArchiveMove = Action & { tasks: TaskWithSubTasks[] };

// Older archive payloads may lack a child list or contain missing nested rows.
type ArchiveTree = Omit<TaskWithSubTasks, 'subTasks' | 'subTaskIds'> & {
  subTaskIds?: string[];
  subTasks?: (Task | null | undefined)[];
};

export interface ArchiveMoveApplication {
  kind: 'archiveMove';
  roots: { id: string; children: string[] }[];
}

export const isArchiveMoveApplication = createIs<ArchiveMoveApplication>();

const archiveRoots = (op: Operation): ArchiveTree[] => {
  if (op.actionType !== ActionType.TASK_SHARED_MOVE_TO_ARCHIVE) return [];
  const tasks = extractActionPayload(op.payload)['tasks'];
  return Array.isArray(tasks)
    ? (tasks as (ArchiveTree | null)[]).filter((task) => task !== null)
    : [];
};

export const archiveMoveRootIds = (op: Operation): string[] =>
  archiveRoots(op).map(({ id }) => id);

export const matchesArchiveMove = (
  op: Operation,
  { roots }: ArchiveMoveApplication,
): boolean => {
  if (!roots.length) return false;
  const byId = new Map(archiveRoots(op).map((task) => [task.id, task]));
  const seen = new Set<string>();
  return roots.every(({ id, children }) => {
    const root = byId.get(id);
    if (!root || seen.has(id) || !children.length) return false;
    seen.add(id);
    const ids = new Set(childIds(root));
    return children.every((child) => !byId.has(child) && ids.delete(child));
  });
};

export const isArchiveMove = (action: Action): action is ArchiveMove =>
  action.type === TaskSharedActions.moveToArchive.type;

const childIds = (root: ArchiveTree): string[] => [
  ...(root.subTaskIds ?? []),
  ...(root.subTasks ?? []).flatMap((child) => (child ? [child.id] : [])),
];

export const preserveReparentedChildren = (
  { tasks }: ArchiveMove,
  state: RootState,
): ArchiveMoveApplication | undefined => {
  const active = state[TASK_FEATURE_NAME];
  const listed = new Set(active.ids);
  const activeTask = (id: string): Task | undefined =>
    listed.has(id) && active.entities[id]?.id === id ? active.entities[id] : undefined;
  const rootsOnWire = tasks as (ArchiveTree | null | undefined)[];
  const rootsToArchive = rootsOnWire.filter((task) => task != null);
  const rootIds = new Set(rootsToArchive.map(({ id }) => id));
  const incomingParents = new Map<string, Set<string>>();
  const targets = new Set(collectTaskAndSubTaskIds(state, [...rootIds]));
  for (const root of rootsToArchive) {
    for (const id of childIds(root)) {
      const parents = incomingParents.get(id) ?? new Set();
      parents.add(root.id);
      incomingParents.set(id, parents);
    }
  }
  const roots = rootsToArchive.flatMap((root) => {
    if (!root.projectId) return [];
    const children = [...new Set(childIds(root))].filter((id) => {
      if (rootIds.has(id) || incomingParents.get(id)?.size !== 1) return false;
      const child = activeTask(id);
      if (child?.projectId !== root.projectId || !child.parentId) return false;
      const parent = activeTask(child.parentId);
      return (
        !!parent &&
        parent.id !== id &&
        !targets.has(parent.id) &&
        !incomingParents.has(parent.id) &&
        parent.projectId === root.projectId &&
        parent.subTaskIds.includes(id)
      );
    });
    return children.length ? [{ id: root.id, children }] : [];
  });
  return roots.length ? { kind: 'archiveMove', roots } : undefined;
};

const archiveMoveApplication = Symbol('archiveMoveApplication');
type ArchiveMoveCarrier = { [archiveMoveApplication]?: ArchiveMoveApplication };

export const getArchiveMoveApplication = (
  action: Action & ArchiveMoveCarrier,
): ArchiveMoveApplication | undefined => action[archiveMoveApplication];

export const applyArchiveMove = <T extends ArchiveMove>(
  action: T,
  application: ArchiveMoveApplication,
): T & ArchiveMoveCarrier => {
  const omitted = new Map(
    application.roots.map(({ id, children }) => [id, new Set(children)]),
  );
  const tasks = action.tasks.map((root) => {
    const children = omitted.get(root.id);
    if (!children) return root;
    const tree: ArchiveTree = root;
    return {
      ...root,
      subTaskIds: (tree.subTaskIds ?? []).filter((id) => !children.has(id)),
      subTasks: (tree.subTasks ?? [])
        .filter((child) => child != null)
        .filter((child) => !children.has(child.id)),
    };
  });
  return { ...action, tasks, [archiveMoveApplication]: application };
};

export type ArchiveMoveReplay = { op: Operation } & (
  | { mode: 'checkpoint' | 'direct'; application: ArchiveMoveApplication }
  | { mode: 'retry' }
);

const archiveMoveReplay = Symbol('archiveMoveReplay');
type ArchiveMoveReplayCarrier = { [archiveMoveReplay]?: ArchiveMoveReplay };

export const withArchiveMoveReplay = <T extends Action>(
  action: T,
  replay: ArchiveMoveReplay,
): T & ArchiveMoveReplayCarrier => ({ ...action, [archiveMoveReplay]: replay });

export const getArchiveMoveReplay = (
  action: Action & ArchiveMoveReplayCarrier,
): ArchiveMoveReplay | undefined => action[archiveMoveReplay];

export const archiveMoveTargetIds = (state: RootState, action: ArchiveMove): string[] => {
  const { tasks } = action;
  const archived = collectTaskAndSubTaskIds(
    state,
    tasks.map(({ id }) => id),
    tasks.flatMap(childIds),
  );
  const application = getArchiveMoveApplication(action);
  if (!application) return archived;
  const kept = new Set(application.roots.flatMap(({ children }) => children));
  return archived.filter((id) => !kept.has(id));
};
