import type { Action, ScannedActionsSubject, Store } from '@ngrx/store';
import { deepEqual } from '@sp/sync-core';
import { taskReducer } from '../../features/tasks/store/task.reducer';
import { selectTaskFeatureState } from '../../features/tasks/store/task.selectors';
import type { TaskState } from '../../features/tasks/task.model';
import type { loadAllData } from '../../root-store/meta/load-all-data.action';
import { isReducerRejectedAction } from '../../root-store/meta/reducer-failure-guard.meta-reducer';

export const dispatchAndCheckReduction = (
  scanned: ScannedActionsSubject | null,
  action: Action,
  dispatch: () => void,
  checkSnapshot?: () => boolean,
): boolean => {
  const reduction = { observed: false, snapshotMatches: false };
  const subscription = scanned?.subscribe((observed) => {
    if (observed === action) {
      reduction.observed = true;
      try {
        reduction.snapshotMatches = checkSnapshot?.() ?? true;
      } catch {
        reduction.snapshotMatches = false;
      }
    }
  });
  try {
    dispatch();
    return (
      reduction.observed && reduction.snapshotMatches && !isReducerRejectedAction(action)
    );
  } finally {
    subscription?.unsubscribe();
  }
};

export const matchesInstalledTaskProjection = (
  store: Pick<Store, 'selectSignal'>,
  load: ReturnType<typeof loadAllData>,
): boolean => {
  const { task } = load.appDataComplete as { task?: TaskState };
  const live = store.selectSignal<TaskState | undefined>(selectTaskFeatureState)();
  if (!task || !live?.isDataLoaded) return false;

  // The actual reduction already reported any missing entities. Omit those IDs
  // before reusing the reducer's task normalization for the comparison.
  const ids = task.ids.filter((id) => task.entities[id]);
  const normalizedLoad = {
    ...load,
    appDataComplete: { ...load.appDataComplete, task: { ...task, ids } },
  };
  const expected = taskReducer(undefined, normalizedLoad);
  return deepEqual(live.ids, expected.ids) && deepEqual(live.entities, expected.entities);
};
