import { ChangeDetectorRef, ElementRef, inject } from '@angular/core';
import { Store } from '@ngrx/store';
import {
  distinctUntilChanged,
  filter,
  of,
  switchMap,
  type BehaviorSubject,
  type Subscription,
} from 'rxjs';
import { OperationCaptureService } from '../../../op-log/capture/operation-capture.service';
import { wasNativeCaptureRejected } from './native-task-lifecycle';
import type { Task, TaskWithReminderData } from '../task.model';
import { TaskService } from '../task.service';
import { selectTaskFeatureState } from '../store/task.selectors';
import { getReminderFocusAfterRemoval } from './reminder-removal-focus';
export { getReminderButtons } from './reminder-removal-focus';

interface ReminderActions {
  clearDeadline: (task: TaskWithReminderData) => void;
  close: () => void;
}

export const injectReminderCompletion = (
  shownIds: BehaviorSubject<string[]>,
  actions: ReminderActions,
): ReminderCompletion => {
  const capture = inject(OperationCaptureService);
  const taskState = inject(Store).selectSignal(selectTaskFeatureState);
  return new ReminderCompletion(
    shownIds,
    actions,
    inject(TaskService),
    inject<ElementRef<HTMLElement>>(ElementRef).nativeElement,
    inject(ChangeDetectorRef),
    () => capture.hasUnrecoveredPersistFailure(),
    () => taskState().isDataLoaded,
  );
};

class ReminderCompletion {
  readonly dismissedIds = new Set<string>();
  private readonly _pending = new Map<
    string,
    { isDeadlineReminder: boolean; completion: Promise<void> }
  >();

  private readonly _failed = new Map<string, boolean>();

  constructor(
    private readonly _shownIds: BehaviorSubject<string[]>,
    private readonly _actions: ReminderActions,
    private readonly _tasks: TaskService,
    private readonly _host: HTMLElement,
    private readonly _changeDetector: ChangeDetectorRef,
    private readonly _unrecovered: () => boolean,
    private readonly _projectionLoaded: () => boolean,
  ) {}

  has(taskId: string): boolean {
    return (
      this._pending.has(taskId) ||
      (this._failed.has(taskId) && (this._unrecovered() || !this._projectionLoaded()))
    );
  }

  keepPending(activeIds: string[]): string[] {
    // The optimistic update can remove a pending row from the worker's next tick.
    if (!this._pending.size && !this._failed.size) return activeIds;
    const active = new Set(activeIds);
    const retained = this._shownIds.value.filter((id) => this.has(id) || active.has(id));
    return [...new Set([...retained, ...activeIds])];
  }

  allDeadlines(active: readonly TaskWithReminderData[]): boolean {
    return (
      active.every((task) => task.isDeadlineReminder) &&
      [...this._pending.values()].every((task) => task.isDeadlineReminder) &&
      [...this._failed].every(([id, isDeadline]) => !this.has(id) || isDeadline)
    );
  }

  markDone(task: TaskWithReminderData): Promise<void> | undefined {
    return this._complete(task, () => {
      this.remove(task.id);
    });
  }

  async markAllDone(tasks: readonly TaskWithReminderData[]): Promise<boolean> {
    for (const task of tasks) {
      const pending = this._complete(task, () => this.dismissedIds.add(task.id));
      if (pending) await pending;
    }
    const ids = this._shownIds.value;
    const remaining = ids.filter((id) => !this.dismissedIds.has(id));
    if (remaining.length && remaining.length !== ids.length) {
      this._shownIds.next(remaining);
    }
    if (!remaining.length) this._actions.close();
    return remaining.length === 0;
  }

  markForCheck(): void {
    this._changeDetector.markForCheck();
  }

  watch(reconcile: (tasks: Task[]) => void): Subscription {
    return this._shownIds
      .pipe(
        switchMap((ids) =>
          (ids.length ? this._tasks.getByIdsLive$(ids) : of([])).pipe(
            // An uninstalled projection can temporarily omit every reminder during recovery.
            filter(() => !this._failed.size || this._projectionLoaded()),
            distinctUntilChanged<Task[]>(sameReminderRows),
          ),
        ),
      )
      .subscribe(reconcile);
  }

  remove(taskId: string): void {
    const restoreFocus = getReminderFocusAfterRemoval(
      this._host,
      taskId,
      this._shownIds.value,
    );
    this.dismissedIds.add(taskId);
    const remaining = this._shownIds.value.filter((id) => id !== taskId);
    if (!remaining.length) {
      this._actions.close();
      return;
    }
    this._shownIds.next(remaining);
    if (restoreFocus)
      setTimeout(() => {
        restoreFocus(this._shownIds.value);
      });
  }

  private _complete(
    task: TaskWithReminderData,
    completeLegacy: () => void,
  ): Promise<void> | undefined {
    if (this.dismissedIds.has(task.id)) return;
    const existing = this._pending.get(task.id)?.completion;
    if (existing) return existing;
    const pending = this._tasks.setDone(task.id);
    if (!pending) {
      if (task.isDeadlineReminder) this._actions.clearDeadline(task);
      completeLegacy();
      return;
    }
    const completion = pending.then((ok) => {
      this._pending.delete(task.id);
      if (ok) {
        this._failed.delete(task.id);
        this.remove(task.id);
      } else {
        if (wasNativeCaptureRejected(pending)) {
          this._failed.set(task.id, !!task.isDeadlineReminder);
        }
        this._shownIds.next([...this._shownIds.value]);
      }
    });
    this._pending.set(task.id, {
      isDeadlineReminder: !!task.isDeadlineReminder,
      completion,
    });
    return completion;
  }
}

const sameReminderRows = (
  previous: readonly (Task | undefined)[],
  current: readonly (Task | undefined)[],
): boolean =>
  previous.length === current.length &&
  previous.every((task, index) => {
    const next = current[index];
    if (!task || !next) return task === next;
    return (
      task.id === next.id &&
      task.isDone === next.isDone &&
      task.remindAt === next.remindAt &&
      task.deadlineRemindAt === next.deadlineRemindAt
    );
  });
