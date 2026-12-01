import type { Action } from '@ngrx/store';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import type { RestoreApplication } from './weekly-restore-plan';

type RestoreAction = ReturnType<typeof TaskSharedActions.restoreTask>;
type AcceptedRestoreAction = RestoreAction & { weeklyOutcome: unknown };

// Only the bulk replay pass can supply this field. Persisted action payloads
// contain string keys and cannot supply a replay result.
const restoreApplication = Symbol('restoreApplication');
type RestoreCarrier = { [restoreApplication]?: RestoreApplication };

type RestoreFailure =
  | 'weeklyRestoreResultMissing'
  | 'weeklyRestoreInvalidPlan'
  | 'weeklyRestoreProjectionUnavailable'
  | 'weeklyRestoreArchiveChanged'
  | 'weeklyRestoreArchiveUnavailable';

export class WeeklyRestoreReplayError extends Error {
  constructor(code: RestoreFailure) {
    super(code);
    this.name = code;
  }
}

export const hasWeeklyRestoreOutcome = (payload: unknown): boolean =>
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
