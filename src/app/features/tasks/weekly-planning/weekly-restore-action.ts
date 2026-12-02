import type { Action } from '@ngrx/store';
import type { RestoreArchiveReplay } from '../../../op-log/persistence/weekly-restore-evidence';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import type { RestoreApplication } from './weekly-restore-plan';

type RestoreAction = ReturnType<typeof TaskSharedActions.restoreTask>;
type AcceptedRestoreAction = RestoreAction & { weeklyOutcome: unknown };

// The local admission and bulk replay paths carry the result outside the payload.
const restoreApplication = Symbol('restoreApplication');
type RestoreCarrier = { [restoreApplication]?: RestoreApplication };
const restoreArchiveReplay = Symbol('restoreArchiveReplay');
type RestoreArchiveCarrier = { [restoreArchiveReplay]?: RestoreArchiveReplay };

type RestoreFailure =
  | 'weeklyRestoreResultMissing'
  | 'weeklyRestoreInvalidEvidence'
  | 'weeklyRestoreEvidenceMismatch'
  | 'weeklyRestoreUnresolved'
  | 'weeklyRestoreInvalidPlan'
  | 'weeklyRestoreProjectionUnavailable'
  | 'weeklyRestoreArchiveChanged'
  | 'weeklyRestoreArchiveUnavailable';

export class WeeklyRestoreArchivePending extends Error {
  constructor() {
    super('weeklyRestoreArchivePending');
  }
}

export class WeeklyRestoreReplayError extends Error {
  constructor(code: RestoreFailure) {
    super(code);
    this.name = code;
  }
}

export const hasWeeklyRestoreOutcome = (
  payload: unknown,
): payload is { weeklyOutcome: unknown } =>
  typeof payload === 'object' &&
  payload !== null &&
  Object.hasOwn(payload, 'weeklyOutcome');

export const isAcceptedRestoreAction = (
  action: Action,
): action is AcceptedRestoreAction =>
  action.type === TaskSharedActions.restoreTask.type && hasWeeklyRestoreOutcome(action);

export const withRestoreApplication = <T extends Action>(
  action: T,
  application: RestoreApplication,
): T & RestoreCarrier => ({ ...action, [restoreApplication]: application });

export const requireRestoreApplication = (
  action: AcceptedRestoreAction & RestoreCarrier,
): RestoreApplication => {
  const application = action[restoreApplication];
  if (!application) throw new WeeklyRestoreReplayError('weeklyRestoreResultMissing');
  return application;
};

export const withRestoreArchiveReplay = <T extends Action>(
  action: T,
  replay: RestoreArchiveReplay,
): T & RestoreArchiveCarrier => ({ ...action, [restoreArchiveReplay]: replay });

export const requireRestoreArchiveReplay = (
  action: AcceptedRestoreAction & RestoreArchiveCarrier,
): RestoreArchiveReplay => {
  const replay = action[restoreArchiveReplay];
  if (!replay) throw new WeeklyRestoreReplayError('weeklyRestoreResultMissing');
  return replay;
};
