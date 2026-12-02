import type { BehaviorSubject } from 'rxjs';
import type { TaskWithReminderData } from '../task.model';

interface ReminderActions {
  complete: (task: TaskWithReminderData) => Promise<boolean> | undefined;
  clearDeadline: (task: TaskWithReminderData) => void;
  remove: (taskId: string) => void;
}

export class ReminderCompletion {
  readonly dismissedIds = new Set<string>();
  private readonly _pending = new Map<
    string,
    { isDeadlineReminder: boolean; completion: Promise<void> }
  >();

  constructor(
    private readonly _shownIds: BehaviorSubject<string[]>,
    private readonly _actions: ReminderActions,
  ) {}

  has(taskId: string): boolean {
    return this._pending.has(taskId);
  }

  keepPending(activeIds: string[]): string[] {
    // The optimistic update can remove a pending row from the worker's next tick.
    if (!this._pending.size) return activeIds;
    const active = new Set(activeIds);
    const retained = this._shownIds.value.filter((id) => this.has(id) || active.has(id));
    return [...new Set([...retained, ...activeIds])];
  }

  allDeadlines(active: readonly TaskWithReminderData[]): boolean {
    return (
      active.every((task) => task.isDeadlineReminder) &&
      [...this._pending.values()].every((task) => task.isDeadlineReminder)
    );
  }

  markDone(task: TaskWithReminderData): Promise<void> | undefined {
    return this._complete(task, () => {
      this._actions.remove(task.id);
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
    return remaining.length === 0;
  }

  private _complete(
    task: TaskWithReminderData,
    completeLegacy: () => void,
  ): Promise<void> | undefined {
    if (this.dismissedIds.has(task.id)) return;
    const existing = this._pending.get(task.id)?.completion;
    if (existing) return existing;
    const pending = this._actions.complete(task);
    if (!pending) {
      if (task.isDeadlineReminder) this._actions.clearDeadline(task);
      completeLegacy();
      return;
    }
    const completion = pending.then((ok) => {
      this._pending.delete(task.id);
      if (ok) this._actions.remove(task.id);
    });
    this._pending.set(task.id, {
      isDeadlineReminder: !!task.isDeadlineReminder,
      completion,
    });
    return completion;
  }
}
