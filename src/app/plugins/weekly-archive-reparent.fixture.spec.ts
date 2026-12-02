import { TestBed } from '@angular/core/testing';
import type { MetaReducer } from '@ngrx/store';
import { INBOX_PROJECT } from '../features/project/project.const';
import type { TaskState } from '../features/tasks/task.model';
import { ArchiveOperationHandler } from '../op-log/apply/archive-operation-handler.service';
import { bulkOperationsMetaReducer } from '../op-log/apply/bulk-hydration.meta-reducer';
import { ActionType, type OperationLogEntry } from '../op-log/core/operation.types';
import { SyncFuzzHarness } from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { META_REDUCERS } from '../root-store/meta/meta-reducer-registry';
import type { RootState } from '../root-store/root-state';
import {
  archives,
  childId,
  log,
  participantIds,
  rootId,
} from './weekly-archive-cold-restore.fixture.spec';

export const projectId = INBOX_PROJECT.id;
export const destinationId = 'other-parent';
export const link = 'https://example.test/child-reference';
export const reparentAction = ActionType.TASK_SHARED_BATCH_UPDATE_PROJECT;
export const flushAction = ActionType.ARCHIVE_FLUSH_YOUNG_TO_OLD;
export const archiveAction = ActionType.TASK_SHARED_MOVE_TO_ARCHIVE;
export const restoreAction = ActionType.TASK_SHARED_RESTORE;

interface TreeView {
  activeIds: string[];
  parentIds: string[];
  rootChildren: string[] | undefined;
  destinationChildren: string[] | undefined;
  childParent: string | undefined;
  projects: (string | null | undefined)[];
  childNotes: string | undefined;
}

export const tree = ({ ids, entities }: TaskState): TreeView => ({
  activeIds: ids
    .filter((id) => participantIds.includes(id) || id === destinationId)
    .sort(),
  parentIds: Object.values(entities)
    .flatMap((entry) => (entry?.subTaskIds.includes(childId) ? [entry.id] : []))
    .sort(),
  rootChildren: entities[rootId]?.subTaskIds.slice(),
  destinationChildren: entities[destinationId]?.subTaskIds.slice(),
  childParent: entities[childId]?.parentId,
  projects: [rootId, childId, destinationId].map((id) => entities[id]?.projectId),
  childNotes: entities[childId]?.notes,
});

export const movedTree: TreeView = {
  activeIds: [...participantIds, destinationId].sort(),
  parentIds: [destinationId],
  rootChildren: [],
  destinationChildren: [childId],
  childParent: destinationId,
  projects: [projectId, projectId, projectId],
  childNotes: link,
};

export const originalTree: TreeView = {
  ...movedTree,
  parentIds: [rootId],
  rootChildren: [childId],
  destinationChildren: [],
  childParent: rootId,
};

export interface Reduction {
  action: ActionType;
  before: TreeView;
  after: TreeView;
}

const archiveActions: readonly ActionType[] = [flushAction, archiveAction, restoreAction];
const observedActions = new Map<string, ActionType>(
  [reparentAction, ...archiveActions].map((type) => [type, type]),
);

export const withReductionObserver = (
  observe: (step: Reduction) => void,
): Promise<SyncFuzzHarness> => {
  const index = META_REDUCERS.indexOf(bulkOperationsMetaReducer);
  const observingBulk: MetaReducer<RootState> = (reduce) =>
    bulkOperationsMetaReducer((state, action) => {
      const observedAction = observedActions.get(action.type);
      if (!state || !observedAction) {
        return reduce(state, action);
      }
      const before = tree(state.tasks);
      const next = reduce(state, action);
      observe({ action: observedAction, before, after: tree(next.tasks) });
      return next;
    });
  // The harness copies the registry synchronously while configuring TestBed.
  META_REDUCERS[index] = observingBulk;
  try {
    return SyncFuzzHarness.create();
  } finally {
    META_REDUCERS[index] = bulkOperationsMetaReducer;
  }
};

interface ArchiveWrite {
  action: string;
  young: string[];
  old: string[];
}

export const observeArchiveWrites = (): ArchiveWrite[] => {
  const handler = TestBed.inject(ArchiveOperationHandler);
  const handle = handler.handleOperation.bind(handler);
  const writes: ArchiveWrite[] = [];
  spyOn(handler, 'handleOperation').and.callFake(async (action) => {
    await handle(action);
    const observedAction = observedActions.get(action.type);
    if (!observedAction || !archiveActions.includes(observedAction)) return;
    const adapter = archives();
    const [young, old] = await Promise.all([
      adapter.loadArchiveYoung(),
      adapter.loadArchiveOld(),
    ]);
    writes.push({
      action: action.type,
      young: [...(young?.task.ids ?? [])].sort(),
      old: [...(old?.task.ids ?? [])].sort(),
    });
  });
  return writes;
};

export const captured = async (
  after: number,
  actionType: ActionType,
): Promise<OperationLogEntry> => {
  const entries = (await log().getOpsAfterSeq(after)).filter(
    ({ op }) => op.actionType === actionType,
  );
  expect(entries).toHaveSize(1);
  const entry = entries.at(0);
  if (!entry) throw new Error(`Missing captured ${actionType}`);
  expect(entry.source).toBe('local');
  return entry;
};

export const expectRemoteApplied = async (opId: string): Promise<void> => {
  const entry = await log().getOpById(opId);
  expect(entry)
    .withContext(opId)
    .toEqual(
      jasmine.objectContaining({ source: 'remote', applicationStatus: 'applied' }),
    );
  expect(entry?.rejectedAt).withContext(opId).toBeUndefined();
  expect(entry?.reducerRejectedAt).withContext(opId).toBeUndefined();
};
