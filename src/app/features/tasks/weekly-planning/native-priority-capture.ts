import type { Action } from '@ngrx/store';
import type { ClientIdService } from '../../../core/util/client-id.service';
import type { RootState } from '../../../root-store/root-state';
import { uuidv7 } from '../../../util/uuid-v7';
import type { Task, TaskPriority } from '../task.model';
import {
  preparePriorityOutcome,
  type WeeklyPriorityOutcome,
} from './weekly-priority-outcome';
import { comparePriorityOrigins } from './weekly-task-merge';
import type { WeeklyPriorityOrigin } from './weekly-task-state';

type Capture = {
  id: string;
  timestamp: number;
  taskId: string;
  accepted: boolean;
  prepare: (clientId: string) => WeeklyPriorityOutcome;
  finish: (committed: boolean) => void;
  reportFailure: () => void;
};
export type PendingPriority = {
  writes: number;
  initialOrigin: WeeklyPriorityOrigin | undefined;
  lastCommitted?: WeeklyPriorityOrigin;
};

// Key both handoffs by object identity so nested dispatch and deferred writes
// keep the exact invocation and never add markers to action payloads.
const captures = new WeakMap<Action, Capture>();
const confirmations = new WeakSet<Partial<Task>>();

export const confirmNativeTaskUpdate = (
  changes: Partial<Task>,
  update: (changes: Partial<Task>) => Promise<boolean> | undefined,
): Promise<boolean> | undefined => {
  confirmations.add(changes);
  try {
    return update(changes);
  } finally {
    confirmations.delete(changes);
  }
};

export const needsNativeTaskConfirmation = (changes: Partial<Task>): boolean =>
  confirmations.has(changes);

export const requireNativeTaskUpdate = async (
  changes: Partial<Task>,
  update: (changes: Partial<Task>) => Promise<boolean> | undefined,
): Promise<void> => {
  const pending = confirmNativeTaskUpdate(changes, update);
  if (pending && !(await pending)) throw new Error('Task update was not committed');
};

export const getNativePriorityCapture = (action: Action): Capture | undefined =>
  captures.get(action);

export const loadNativePriorityClient = async (
  clients: Pick<ClientIdService, 'loadCommittedClientId' | 'getOrGenerateClientId'>,
): Promise<string> =>
  (await clients.loadCommittedClientId()) ?? (await clients.getOrGenerateClientId());

export const acceptNativePriorityCapture = (
  action: Action,
  before: unknown,
  after: unknown,
): void => {
  const capture = captures.get(action);
  if (!capture) return;
  const previous = (before as RootState | undefined)?.tasks.entities[capture.taskId];
  const current = (after as RootState).tasks.entities[capture.taskId];
  capture.accepted = !!current && current !== previous;
};

export const createNativePriorityCapture = (
  task: Task,
  priority: TaskPriority | null,
  clientId: string | undefined,
  pending: Map<string, PendingPriority>,
  readTask: () => Task | undefined,
  publish: (fields: Pick<Task, 'priority' | 'weeklyFieldOrigins'>) => void,
): {
  bind: (action: Action) => void;
  timestamp: number;
  outcome: WeeklyPriorityOutcome | undefined;
  committed: Promise<boolean>;
} => {
  const id = uuidv7();
  const timestamp = Date.now();
  const queue = pending.get(task.id) ?? {
    writes: 0,
    initialOrigin: task.weeklyFieldOrigins?.priority,
  };
  // An earlier cold write may still be waiting for its generation.
  const candidate = queue.writes === 0 ? clientId : undefined;
  pending.set(task.id, queue);
  queue.writes++;
  const currentTask = (): Task | undefined => {
    const current = readTask();
    return current?.created === task.created ? current : undefined;
  };
  let outcome: WeeklyPriorityOutcome | undefined;
  const prepare = (committedClient: string): WeeklyPriorityOutcome => {
    if (outcome) return outcome;
    const liveOrigin = currentTask()?.weeklyFieldOrigins?.priority;
    const previousOrigin = [
      queue.initialOrigin,
      queue.lastCommitted,
      liveOrigin,
    ].reduce<WeeklyPriorityOrigin | null>(
      (best, origin) =>
        origin && comparePriorityOrigins(origin, best) > 0 ? origin : best,
      null,
    );
    outcome = preparePriorityOutcome(
      {
        id: task.id,
        weeklyFieldOrigins: previousOrigin ? { priority: previousOrigin } : undefined,
      },
      priority,
      {
        clientId: committedClient,
        opId: id,
        acceptedAtUtc: timestamp,
      },
    );
    return outcome;
  };
  if (candidate) prepare(candidate);

  let settle!: (committed: boolean) => void;
  const committed = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  let finished = false;
  const capture: Capture = {
    id,
    timestamp,
    taskId: task.id,
    accepted: false,
    prepare,
    reportFailure: () => {
      settle(false);
    },
    finish: (written) => {
      if (finished) return;
      finished = true;
      if (--queue.writes === 0) pending.delete(task.id);
      settle(written);
      if (!outcome) return;
      const { fields } = outcome;
      const origin = fields.weeklyFieldOrigins.priority;
      if (written) queue.lastCommitted = origin;
      const current = currentTask();
      if (!current) return;
      const currentOrigin = current.weeklyFieldOrigins?.priority ?? null;
      if (written && comparePriorityOrigins(origin, currentOrigin) > 0) {
        publish({
          priority,
          weeklyFieldOrigins: { ...current.weeklyFieldOrigins, priority: origin },
        });
      } else if (!written && candidate && currentOrigin?.opId === id) {
        const { priority: previous } = task;
        const origins = { ...current.weeklyFieldOrigins };
        delete origins.priority;
        const previousOrigin = task.weeklyFieldOrigins?.priority;
        if (previousOrigin) origins.priority = previousOrigin;
        publish({
          priority: previous,
          weeklyFieldOrigins: Object.keys(origins).length ? origins : undefined,
        });
      }
    },
  };
  return {
    bind: (action) => {
      captures.set(action, capture);
    },
    timestamp,
    outcome,
    committed,
  };
};
