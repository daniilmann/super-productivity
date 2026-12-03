import type { Injector } from '@angular/core';
import { TaskArchiveService } from '../../features/archive/task-archive.service';
import { ArchiveStoreService } from '../persistence/archive-store.service';
import { applyReturnReasonToArchive } from '../../features/archive/weekly-return-reason-archive';
import {
  isReturnReasonUpdate,
  readReturnReasonOutcome,
} from '../../features/tasks/weekly-planning/weekly-return-reason-outcome';
import type { Action } from '@ngrx/store';
import type { RemoteApplyWindowPort } from '@sp/sync-core';
import { flushYoungToOld } from '../../features/archive/store/archive.actions';
import {
  projectRestoreArchives,
  type RestoreArchives,
} from '../../features/archive/weekly-restore-archive';
import { TASK_FEATURE_NAME } from '../../features/tasks/store/task.reducer';
import { TAG_FEATURE_NAME } from '../../features/tag/store/tag.reducer';
import {
  hasWeeklyRestoreOutcome,
  isAcceptedRestoreAction,
  requireRestoreApplication,
  WeeklyRestoreReplayError,
  withRestoreApplication,
  withRestoreArchiveReplay,
} from '../../features/tasks/weekly-planning/weekly-restore-action';
import {
  applyAcceptedRestore,
  type ArchiveRootChange,
  type RestoreApplication,
  type RestorePlan,
} from '../../features/tasks/weekly-planning/weekly-restore-plan';
import type { RootState } from '../../root-store/root-state';
import { loadAllData } from '../../root-store/meta/load-all-data.action';
import { TaskSharedActions } from '../../root-store/meta/task-shared.actions';
import {
  ActionType,
  extractActionPayload,
  type Operation,
} from '../core/operation.types';
import type { ApplyOperationsOptions } from '../core/types/apply.types';
import type { PersistentAction } from '../core/persistent-action.interface';
import {
  RETURN_REASON_APPLICATION,
  withStagedRestores,
  type ArchiveApplication,
} from '../persistence/weekly-restore-evidence';
import {
  applyArchiveMove,
  getArchiveMoveApplication,
  isArchiveMove,
  preserveReparentedChildren,
  withArchiveMoveReplay,
} from './archive-move-reparent';
import { convertOpToAction } from './operation-converter.util';
import { withProjectedArchiveMoveTags } from './archive-move-writer';
import {
  archiveRootChanges,
  isValidRestoreTree,
  movesWithStableTags,
  projectArchiveFlush,
  projectArchiveMove,
  projectStoredArchiveRootChanges,
  projectArchiveSnapshot,
  type ArchiveProjection,
} from './bulk-weekly-archive-projection';

type AffectsArchive = (action: Action) => boolean;

const isAcceptedRestoreOp = (op: Operation): boolean =>
  (op.actionType === ActionType.TASK_SHARED_RESTORE &&
    hasWeeklyRestoreOutcome(extractActionPayload(op.payload))) ||
  isReturnReasonUpdate(op.actionType, extractActionPayload(op.payload));

const mayChangeArchives = (
  action: Action,
  archives: ArchiveProjection,
  affectsArchive: AffectsArchive,
): boolean => {
  const isArchived = (id: string | number): boolean =>
    !archives.young ||
    !archives.old ||
    Object.hasOwn(archives.young.entities, id) ||
    Object.hasOwn(archives.old.entities, id);
  if (action.type === TaskSharedActions.updateTask.type) {
    return isArchived(
      (action as ReturnType<typeof TaskSharedActions.updateTask>).task.id,
    );
  }
  if (action.type === TaskSharedActions.updateTasks.type) {
    return (action as ReturnType<typeof TaskSharedActions.updateTasks>).tasks.some(
      ({ id }) => isArchived(id),
    );
  }
  return affectsArchive(action);
};

interface RestorePass {
  prepare(state: unknown, action: Action, opId: string): Action;
  record?(opId: string, action: Action, state: unknown): void;
  commit?(): void;
}

class WeeklyRestorePass implements RestorePass {
  private readonly _results = new Map<string, ArchiveApplication>();
  private readonly _projectedMoveTags = new Map<string, Set<string>>();
  private _moveCountAtRestore = 0;
  private readonly _preparedRootChanges = new Map<
    string,
    Map<string, ArchiveRootChange>
  >();

  constructor(
    private _archives: ArchiveProjection,
    private readonly _affectsArchive: AffectsArchive,
    private readonly _stableTagMoves: Set<string>,
    private readonly _rootChanges: Map<string, ArchiveRootChange>,
    private readonly _collect: (
      results: ReadonlyMap<string, ArchiveApplication>,
      moveTags: ReadonlyMap<string, Set<string>>,
    ) => void,
  ) {}

  prepare(state: unknown, action: Action, opId: string): Action {
    const rootState = state as RootState | undefined;
    const active = rootState?.[TASK_FEATURE_NAME];
    if (rootState && active && isArchiveMove(action)) {
      const application = preserveReparentedChildren(action, rootState);
      if (!application) return action;
      this._preparedRootChanges.set(opId, archiveRootChanges(action, application));
      return applyArchiveMove(action, application);
    }
    if (!isAcceptedRestoreAction(action)) return action;
    const { young, old } = this._archives;
    if (!active || !young || !old) {
      throw new WeeklyRestoreReplayError('weeklyRestoreProjectionUnavailable');
    }

    let application: RestoreApplication;
    try {
      const plan = action.weeklyOutcome as RestorePlan;
      if (plan.rootId !== action.task.id || !isValidRestoreTree(plan)) {
        throw new WeeklyRestoreReplayError('weeklyRestoreInvalidPlan');
      }
      application = applyAcceptedRestore(
        plan,
        active,
        young,
        old,
        this._rootChanges.get(plan.rootId),
      );
    } catch {
      throw new WeeklyRestoreReplayError('weeklyRestoreInvalidPlan');
    }
    // The accepted active record already carries its placement.
    return withRestoreApplication({ ...action, restoreToToday: undefined }, application);
  }

  record(opId: string, action: Action, state: unknown): void {
    if (isReturnReasonUpdate(action.type, action) && 'weeklyOutcome' in action) {
      const outcome = readReturnReasonOutcome(action.weeklyOutcome);
      if (outcome) {
        this._results.set(opId, RETURN_REASON_APPLICATION);
        const { young, old } = this._archives;
        this._archives = {
          young: young && applyReturnReasonToArchive(young, outcome),
          old: old && applyReturnReasonToArchive(old, outcome),
        };
      }
      return;
    }
    if (isAcceptedRestoreAction(action)) {
      const application = requireRestoreApplication(action);
      const { young, old } = this._archives;
      if (young && old)
        this._archives = projectRestoreArchives({ young, old }, application);
      this._results.set(opId, application);
      this._moveCountAtRestore = this._projectedMoveTags.size;
    } else if (action.type === loadAllData.type) {
      this._rootChanges.clear();
      const snapshot = action as ReturnType<typeof loadAllData> & PersistentAction;
      this._archives = projectArchiveSnapshot(
        this._archives,
        snapshot.appDataComplete,
        snapshot.meta.opType,
      );
    } else if (action.type === flushYoungToOld.type) {
      try {
        this._archives = projectArchiveFlush(
          this._archives,
          (action as ReturnType<typeof flushYoungToOld>).timestamp,
        );
      } catch {
        this._archives = {};
      }
    } else if (isArchiveMove(action)) {
      const { tasks } = action;
      for (const task of tasks) this._rootChanges.delete(task.id);
      const application = getArchiveMoveApplication(action);
      if (application) {
        this._results.set(opId, application);
        for (const [id, change] of this._preparedRootChanges.get(opId) ?? [])
          this._rootChanges.set(id, change);
      }
      this._archives = {
        ...this._archives,
        young: this._projectMove(opId, tasks, state),
      };
    } else if (mayChangeArchives(action, this._archives, this._affectsArchive)) {
      // The legacy side effects run after reducers, some using the final store.
      // A later restore needs a proven projection through that archive write.
      this._archives = {};
    }
  }

  commit(): void {
    this._collect(
      this._results,
      new Map([...this._projectedMoveTags].slice(0, this._moveCountAtRestore)),
    );
  }

  private _projectMove(
    opId: string,
    tasks: ReturnType<typeof TaskSharedActions.moveToArchive>['tasks'],
    state: unknown,
  ): ArchiveProjection['young'] {
    try {
      const ids = (state as RootState | undefined)?.[TAG_FEATURE_NAME].ids;
      const tags =
        this._stableTagMoves.has(opId) && ids ? new Set(ids as string[]) : undefined;
      const young = projectArchiveMove(this._archives.young, tasks, tags);
      if (young && tags) this._projectedMoveTags.set(opId, tags);
      return young;
    } catch {
      return undefined;
    }
  }
}

type CreatePass = (operations: readonly Operation[]) => RestorePass;
let createPass: ((action: Action) => CreatePass | undefined) | undefined;

export const beginWeeklyRestorePass = (
  action: Action,
  operations: readonly Operation[],
): RestorePass | undefined => createPass?.(action)?.(operations);

const withRestorePass = (action: Action, pass: CreatePass, run: () => void): void => {
  const previous = createPass;
  createPass = (candidate) => (candidate === action ? pass : undefined);
  try {
    run();
  } finally {
    createPass = previous;
  }
};

export const replayStoredRestoreApplications = (
  action: Action,
  applications: ReadonlyMap<string, ArchiveApplication>,
  run: () => void,
): void => {
  if (applications.size === 0) {
    run();
    return;
  }
  withRestorePass(
    action,
    () => ({
      prepare: (_state, taskAction, opId) => {
        const application = applications.get(opId);
        if (!application) return taskAction;
        if ('kind' in application)
          return application.kind === 'archiveMove' && isArchiveMove(taskAction)
            ? applyArchiveMove(taskAction, application)
            : taskAction;
        return isAcceptedRestoreAction(taskAction)
          ? withRestoreApplication(
              { ...taskAction, restoreToToday: undefined },
              application,
            )
          : taskAction;
      },
    }),
    run,
  );
};

export const hasArchiveReplayOps = (ops: readonly Operation[]): boolean =>
  ops.some(
    (op) =>
      op.actionType === ActionType.TASK_SHARED_MOVE_TO_ARCHIVE || isAcceptedRestoreOp(op),
  );

const readArchiveRootChanges = async (
  injector: Injector,
  ops: readonly Operation[],
): Promise<Map<string, ArchiveRootChange>> => {
  const roots = new Set(
    ops.flatMap((op) =>
      op.actionType === ActionType.TASK_SHARED_RESTORE &&
      isAcceptedRestoreOp(op) &&
      op.entityId
        ? [op.entityId]
        : [],
    ),
  );
  if (!roots.size) return new Map();
  const archive = injector.get(ArchiveStoreService).archiveMove();
  const proofs = await Promise.all(
    [...roots].map(async (id) => ({ id, proof: await archive.read(id) })),
  );
  return projectStoredArchiveRootChanges(proofs);
};

interface PreparedWeeklyRestore {
  window: RemoteApplyWindowPort;
  dispatch: (bulkAction: Action, run: () => void) => void;
  operationToAction: typeof convertOpToAction;
  onReducersCommitted?: ApplyOperationsOptions['onReducersCommitted'];
}

export const prepareWeeklyRestoreReplay = async (
  window: RemoteApplyWindowPort,
  injector: Injector,
  ops: readonly Operation[],
  {
    options,
    affectsArchive,
  }: { options: ApplyOperationsOptions; affectsArchive: AffectsArchive },
): Promise<PreparedWeeklyRestore> => {
  const { skipReducerDispatch, onReducersCommitted } = options;
  if (skipReducerDispatch) {
    return {
      window,
      dispatch: (_action, run) => {
        run();
      },
      operationToAction: (op) => archiveReplayAction(op, 'retry'),
    };
  }
  window.startApplyingRemoteOps();
  let archives: RestoreArchives | undefined;
  let rootChanges = new Map<string, ArchiveRootChange>();
  try {
    if (ops.some(isAcceptedRestoreOp)) {
      archives = await injector.get(TaskArchiveService).readRestoreArchives();
      rootChanges = await readArchiveRootChanges(injector, ops);
    }
  } catch {
    // The reducer reports a stable failure without exposing the storage error.
  }
  let committed: ReadonlyMap<string, ArchiveApplication> = new Map();
  let committedMoveTags: ReadonlyMap<string, Set<string>> = new Map();
  return {
    window: {
      startApplyingRemoteOps: () => undefined,
      endApplyingRemoteOps: () => {
        window.endApplyingRemoteOps();
      },
      startPostSyncCooldown: () => {
        window.startPostSyncCooldown();
      },
    },
    dispatch: (bulkAction, run) => {
      withRestorePass(
        bulkAction,
        (operations) =>
          new WeeklyRestorePass(
            archives ?? {},
            affectsArchive,
            movesWithStableTags(operations),
            new Map(rootChanges),
            (results, moveTags) => {
              committed = results;
              committedMoveTags = moveTags;
            },
          ),
        run,
      );
    },
    operationToAction: (op) => {
      const action = archiveReplayAction(
        op,
        onReducersCommitted ? 'checkpoint' : 'direct',
        committed.get(op.id),
      );
      const tags = committedMoveTags.get(op.id);
      return tags ? withProjectedArchiveMoveTags(action, tags) : action;
    },
    onReducersCommitted:
      onReducersCommitted &&
      ((applied, failures) =>
        withStagedRestores(applied, committed, () =>
          onReducersCommitted(applied, failures),
        )),
  };
};

const archiveReplayAction = (
  op: Operation,
  mode: 'checkpoint' | 'direct' | 'retry',
  application?: ArchiveApplication,
): ReturnType<typeof convertOpToAction> => {
  const action = convertOpToAction(op);
  if (isArchiveMove(action)) {
    const move =
      application && 'kind' in application && application.kind === 'archiveMove'
        ? application
        : undefined;
    if (mode === 'retry') return withArchiveMoveReplay(action, { op, mode });
    return move ? withArchiveMoveReplay(action, { op, mode, application: move }) : action;
  }
  const updatesReason = isReturnReasonUpdate(action.type, action);
  if (!isAcceptedRestoreAction(action) && !updatesReason) return action;
  if (mode !== 'direct')
    return withRestoreArchiveReplay(action, { op, mode: 'checkpoint' });
  const direct = updatesReason ? RETURN_REASON_APPLICATION : application;
  return direct
    ? withRestoreArchiveReplay(action, { op, mode: 'direct', application: direct })
    : action;
};
