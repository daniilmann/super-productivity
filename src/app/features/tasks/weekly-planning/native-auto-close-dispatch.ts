import type { Action } from '@ngrx/store';
import type { Task } from '../task.model';

export interface NativeAutoClose {
  parent: Task;
  confirm: () => Promise<boolean>;
}

export type ObserveNativeAutoClose = (close: NativeAutoClose) => void;

export const nativeAutoCloseObservers = new WeakMap<Action, ObserveNativeAutoClose>();

export const dispatchObservingAutoClose = (
  action: Action,
  dispatch: (action: Action) => void,
  observe?: ObserveNativeAutoClose,
): void => {
  if (observe) nativeAutoCloseObservers.set(action, observe);
  try {
    dispatch(action);
  } finally {
    nativeAutoCloseObservers.delete(action);
  }
};
