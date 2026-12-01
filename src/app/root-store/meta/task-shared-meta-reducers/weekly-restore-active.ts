import type { Action } from '@ngrx/store';
import {
  TASK_FEATURE_NAME,
  taskAdapter,
} from '../../../features/tasks/store/task.reducer';
import type { Task } from '../../../features/tasks/task.model';
import {
  isAcceptedRestoreAction,
  requireRestoreApplication,
} from '../../../features/tasks/weekly-planning/weekly-restore-action';
import type { RootState } from '../../root-state';

type IndexRestored = (
  state: RootState,
  updatedState: RootState,
  root: Pick<Task, 'id' | 'projectId'> | undefined,
  ids: string[],
) => RootState;

export const applyWeeklyRestoreActive = (
  state: RootState,
  action: Action,
  indexRestored: IndexRestored,
): RootState | undefined => {
  if (!isAcceptedRestoreAction(action)) return undefined;
  const application = requireRestoreApplication(action);
  const tasks = Object.values(application.byId).flatMap(({ active }) =>
    active.kind === 'set' ? [active.task] : [],
  );
  if (tasks.length === 0) return state;

  const active = taskAdapter.setMany(tasks, state[TASK_FEATURE_NAME]);
  const updatedState = { ...state, [TASK_FEATURE_NAME]: active };
  const inserted = tasks.filter(({ id }) => !state[TASK_FEATURE_NAME].entities[id]);
  if (inserted.length === 0) return updatedState;
  return indexRestored(
    state,
    updatedState,
    inserted.find(({ id }) => id === application.rootId),
    inserted.map(({ id }) => id),
  );
};
