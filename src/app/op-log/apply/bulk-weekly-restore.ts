import type { Action } from '@ngrx/store';
import type { RemoteApplyWindowPort } from '@sp/sync-core';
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
import { TaskSharedActions } from '../../root-store/meta/task-shared.actions';
import {
  ActionType,
  extractActionPayload,
  type Operation,
} from '../core/operation.types';
import type { ApplyOperationsOptions } from '../core/types/apply.types';
import { withStagedRestores } from '../persistence/weekly-restore-evidence';
import { convertOpToAction } from './operation-converter.util';

type AffectsArchive = (action: Action) => boolean;

const isAcceptedRestoreOp = (op: Operation): boolean =>
  op.actionType === ActionType.TASK_SHARED_RESTORE &&
  hasWeeklyRestoreOutcome(extractActionPayload(op.payload));

const mayChangeArchives = (
  action: Action,
  archives: RestoreArchives,
  affectsArchive: AffectsArchive,
): boolean => {
  const isArchived = (id: string | number): boolean =>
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

class WeeklyRestorePass {
  private readonly _results = new Map<string, RestoreApplication>();

  constructor(
    private _archives: RestoreArchives | undefined,
    private readonly _affectsArchive: AffectsArchive,
    private readonly _collect: (results: ReadonlyMap<string, RestoreApplication>) => void,
  ) {}

  prepare(state: unknown, action: Action): Action {
    if (!isAcceptedRestoreAction(action)) return action;
    const active = (state as RootState | undefined)?.[TASK_FEATURE_NAME];
    if (!active || !this._archives) {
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
        this._archives.young,
        this._archives.old,
      );
    } catch {
      throw new WeeklyRestoreReplayError('weeklyRestoreInvalidPlan');
    }
    // The accepted active record already carries its placement.
    return withRestoreApplication({ ...action, restoreToToday: undefined }, application);
  }

  record(opId: string, action: Action): void {
    if (!this._archives) return;
    if (isAcceptedRestoreAction(action)) {
      const application = requireRestoreApplication(action);
      this._archives = projectRestoreArchives(this._archives, application);
      this._results.set(opId, application);
    } else if (mayChangeArchives(action, this._archives, this._affectsArchive)) {
      // The legacy side effects run after reducers, some using the final store.
      // A later restore needs a proven projection through that archive write.
      this._archives = undefined;
    }
  }

  commit(): void {
    this._collect(this._results);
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

let createPass: ((action: Action) => WeeklyRestorePass | undefined) | undefined;

export const beginWeeklyRestorePass = (action: Action): WeeklyRestorePass | undefined =>
  createPass?.(action);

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
  let committed: ReadonlyMap<string, RestoreApplication> = new Map();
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
    dispatch: (bulkAction: Action, run: () => void): void => {
      const previous = createPass;
      createPass = (action) =>
        action === bulkAction
          ? new WeeklyRestorePass(archives, affectsArchive, (results) => {
              committed = results;
            })
          : undefined;
      try {
        run();
      } finally {
        createPass = previous;
      }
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
  application?: RestoreApplication,
): ReturnType<typeof convertOpToAction> => {
  const action = convertOpToAction(op);
  if (!isAcceptedRestoreAction(action)) return action;
  if (checkpointed) return withRestoreArchiveReplay(action, { op, mode: 'checkpoint' });
  return application
    ? withRestoreArchiveReplay(action, { op, mode: 'direct', application })
    : action;
};
