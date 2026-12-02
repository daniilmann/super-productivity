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
import { convertOpToAction } from './operation-converter.util';
import {
  movesWithStableTags,
  projectArchiveFlush,
  projectArchiveMove,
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

  constructor(
    private _archives: ArchiveProjection,
    private readonly _affectsArchive: AffectsArchive,
    private readonly _stableTagMoves: Set<string>,
    private readonly _collect: (results: ReadonlyMap<string, ArchiveApplication>) => void,
  ) {}

  prepare(state: unknown, action: Action): Action {
    if (!isAcceptedRestoreAction(action)) return action;
    const active = (state as RootState | undefined)?.[TASK_FEATURE_NAME];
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
      application = applyAcceptedRestore(plan, active, young, old);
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
    } else if (action.type === loadAllData.type) {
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
    } else if (action.type === TaskSharedActions.moveToArchive.type) {
      const { tasks } = action as ReturnType<typeof TaskSharedActions.moveToArchive>;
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
    this._collect(this._results);
  }

  private _projectMove(
    opId: string,
    tasks: ReturnType<typeof TaskSharedActions.moveToArchive>['tasks'],
    state: unknown,
  ): ArchiveProjection['young'] {
    try {
      return projectArchiveMove(
        this._archives.young,
        tasks,
        this._stableTagMoves.has(opId) ? (state as RootState | undefined) : undefined,
      );
    } catch {
      return undefined;
    }
  }
}

const isValidRestoreTree = ({ rootId, participants }: RestorePlan): boolean => {
  const root = participants.find(({ task }) => task.id === rootId)?.task;
  if (!root) return false;
  const ids = new Set<string>();
  const children = new Set(root.subTaskIds);
  for (const { task } of participants) {
    if (typeof task.id !== 'string' || Object.hasOwn(Object.prototype, task.id))
      return false;
    if (ids.has(task.id)) return false;
    if (task.id !== rootId && (!children.has(task.id) || task.parentId !== rootId))
      return false;
    ids.add(task.id);
  }
  return true;
};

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
  applications: ReadonlyMap<string, RestoreApplication>,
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
        return application && isAcceptedRestoreAction(taskAction)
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

export const hasAcceptedRestoreOps = (ops: readonly Operation[]): boolean =>
  ops.some(isAcceptedRestoreOp);

interface PreparedWeeklyRestore {
  window: RemoteApplyWindowPort;
  dispatch: (bulkAction: Action, run: () => void) => void;
  operationToAction: typeof convertOpToAction;
  onReducersCommitted?: ApplyOperationsOptions['onReducersCommitted'];
}

export const prepareWeeklyRestoreReplay = async (
  window: RemoteApplyWindowPort,
  readArchives: () => Promise<RestoreArchives>,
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
      operationToAction: (op) => archiveReplayAction(op, true),
    };
  }
  window.startApplyingRemoteOps();
  let archives: RestoreArchives | undefined;
  try {
    archives = await readArchives();
  } catch {
    // The reducer reports a stable failure without exposing the storage error.
  }
  let committed: ReadonlyMap<string, ArchiveApplication> = new Map();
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
            (results) => {
              committed = results;
            },
          ),
        run,
      );
    },
    operationToAction: (op) =>
      archiveReplayAction(op, !!onReducersCommitted, committed.get(op.id)),
    onReducersCommitted:
      onReducersCommitted &&
      ((ops, failures) =>
        withStagedRestores(ops, committed, () => onReducersCommitted(ops, failures))),
  };
};

const archiveReplayAction = (
  op: Operation,
  checkpointed: boolean,
  application?: ArchiveApplication,
): ReturnType<typeof convertOpToAction> => {
  const action = convertOpToAction(op);
  const updatesReason = isReturnReasonUpdate(action.type, action);
  if (!isAcceptedRestoreAction(action) && !updatesReason) return action;
  if (checkpointed) return withRestoreArchiveReplay(action, { op, mode: 'checkpoint' });
  const direct = updatesReason ? RETURN_REASON_APPLICATION : application;
  return direct
    ? withRestoreArchiveReplay(action, { op, mode: 'direct', application: direct })
    : action;
};
