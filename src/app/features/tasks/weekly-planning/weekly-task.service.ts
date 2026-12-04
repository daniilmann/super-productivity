import { inject, Injectable, Injector } from '@angular/core';
import { type Action, Store } from '@ngrx/store';
import { deepEqual } from '@sp/sync-core';
import type {
  WeeklyTaskCommand,
  WeeklyTaskOverview,
  WeeklyTaskOverviewQuery,
} from '@super-productivity/plugin-api';
import { firstValueFrom } from 'rxjs';
import { ArchiveDbAdapter } from '../../../core/persistence/archive-db-adapter.service';
import { LockAcquisitionTimeoutError } from '../../../op-log/core/errors/sync-errors';
import { LOCK_NAMES } from '../../../op-log/core/operation-log.const';
import { LockService } from '../../../op-log/sync/lock.service';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import type { RootState } from '../../../root-store/root-state';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import { archiveTasks } from '../../archive/weekly-restore-archive';
import { selectTaskFeatureState } from '../store/task.selectors';
import type { Task } from '../task.model';
import { type WeeklyDoneDateOutcome } from './weekly-active-outcome';
import {
  dispatchObservingAutoClose,
  type ObserveNativeAutoClose,
} from './native-auto-close-dispatch';
import { preparePriorityOutcome } from './weekly-priority-outcome';
import {
  prepareActiveLifecycle,
  type PrepareWeeklyAction,
} from './prepare-weekly-active-lifecycle';
import {
  doneDateChanges,
  getDoneDateOrigin,
  prepareDoneDateOrigin,
} from './weekly-task-done-date';
import {
  encodeLifecycle,
  getPriorityTokenFields,
  getWeeklyOverviewTime,
  projectWeeklyOverview,
  type WeeklyOverviewSources,
} from './weekly-task-overview';
import {
  getWeeklyToken,
  hasUnsupportedWeeklyFormat,
  isCalendarWeek,
  type ActiveWeeklyIntent,
} from './weekly-task-state';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { createWeeklyOverviewTokenEncoder } from './weekly-overview-token';
import {
  prepareArchiveReopen,
  type ArchiveReopenCommand,
} from './prepare-weekly-archive-reopen';
import { resumeLocalArchiveReopen } from '../../../op-log/persistence/local-weekly-restore';
import { WeeklyRestoreArchivePending } from './weekly-restore-action';
import {
  acceptWeeklyTaskWrite,
  type ActiveCommandAdmission,
} from './accept-weekly-task-write';

import {
  prepareWeeklyReturnReason,
  type ReturnReasonCommand,
} from './prepare-weekly-return-reason';

type ActiveLifecycleCommand = (ActiveWeeklyIntent | ArchiveReopenCommand) & {
  taskId: string;
  requestId: string;
  expectedToken: string;
};
type PriorityCommand = Extract<WeeklyTaskCommand, { kind: 'setPriority' }>;

export interface NativeLifecycleOptions {
  readonly observeAutoClose?: ObserveNativeAutoClose;
  readonly source?: 'task-row';
}

@Injectable({ providedIn: 'root' })
export class WeeklyTaskService {
  private readonly _clock = inject(ServerClock);
  private readonly _locks = inject(LockService);
  private readonly _injector = inject(Injector);
  private readonly _encodeOverviewToken = createWeeklyOverviewTokenEncoder();

  async readOverview(query: WeeklyTaskOverviewQuery = {}): Promise<WeeklyTaskOverview> {
    const { restoreTaskId } = query;
    const sources =
      restoreTaskId === undefined
        ? await this._readOverviewSources()
        : await this._locks
            .request(LOCK_NAMES.TASK_ARCHIVE, () => this._readOverviewSources(true))
            .catch((error: unknown) => {
              if (!(error instanceof LockAcquisitionTimeoutError)) throw error;
              return this._readOverviewSources();
            });
    return projectWeeklyOverview(
      sources,
      { restoreTaskId },
      this._injector.get(WEEKLY_TASK_WRITE_ENABLED),
      this._encodeOverviewToken,
    );
  }

  private async _readOverviewSources(
    archiveReadUnderLock = false,
  ): Promise<WeeklyOverviewSources> {
    const archive = this._injector.get(ArchiveDbAdapter);
    const [young, old] = await Promise.allSettled([
      archive.loadArchiveYoung(),
      archive.loadArchiveOld(),
    ]);
    const store = this._injector.get(Store);
    const { ids, entities, isDataLoaded } = await firstValueFrom(
      store.select(selectTaskFeatureState),
    );
    return {
      active: { ids, entities, isDataLoaded },
      young: young.status === 'fulfilled' ? archiveTasks(young.value) : undefined,
      old: old.status === 'fulfilled' ? archiveTasks(old.value) : undefined,
      archiveReadUnderLock,
      time: getWeeklyOverviewTime(this._clock.nowInterval()),
    };
  }

  async accept(
    writeEnabled: boolean,
    readCurrent: () => PrepareWeeklyAction,
    dispatch: (action: Action) => void,
  ): Promise<void> {
    await acceptWeeklyTaskWrite(this._injector, writeEnabled, readCurrent, dispatch);
  }

  executeActiveLifecycle(
    command: ActiveLifecycleCommand,
    admission?: ActiveCommandAdmission,
  ): Promise<{ opId: string }> {
    return this.executeActiveCommand(command, admission);
  }

  async executeActiveCommand(
    command: ActiveLifecycleCommand | PriorityCommand | ReturnReasonCommand,
    admission?: ActiveCommandAdmission,
  ): Promise<{ opId: string }> {
    const writeEnabled = this._injector.get(WEEKLY_TASK_WRITE_ENABLED);
    if (!writeEnabled) throw new Error('Weekly task writes are disabled');

    const store = this._injector.get<Store<RootState>>(Store);
    if (command.kind === 'setReturnReason') {
      return this._setReturnReason(command, store, admission);
    }
    const { taskId, requestId, expectedToken, ...requested } = command;
    const intent =
      requested.kind === 'plan'
        ? { ...requested, week: { ...requested.week } }
        : requested;
    if (intent.kind === 'plan' && !isCalendarWeek(intent.week))
      throw new Error('invalidInput');
    if (command.kind === 'reopen') {
      const active = store.selectSignal(selectTaskFeatureState);
      if (!Object.hasOwn(active().entities, taskId)) {
        return this._reopenFromArchive({ ...command, kind: 'reopen' }, store, admission);
      }
      if ('restoreToken' in command && command.restoreToken !== undefined)
        throw new Error('staleTask');
    }
    const readTask = this._readActiveTask(store, taskId);
    const shown = readTask();
    // HMAC is asynchronous. Compare its exact input to the live token under the lock.
    const shownToken = getWeeklyToken(shown, 'active');
    const shownPriority =
      intent.kind === 'setPriority' && getPriorityTokenFields(shown, 'active');
    const [encodedToken, encodedPriority] = await Promise.all([
      encodeLifecycle(this._encodeOverviewToken, shownToken),
      shownPriority && this._encodeOverviewToken('priority', ...shownPriority),
    ]);
    const committed = await acceptWeeklyTaskWrite(
      this._injector,
      writeEnabled,
      () => {
        const task = readTask();
        if (
          encodedToken !== expectedToken ||
          !deepEqual(getWeeklyToken(task, 'active'), shownToken)
        ) {
          throw new Error('staleTask');
        }
        if (intent.kind !== 'setPriority') {
          return prepareActiveLifecycle(task, intent, requestId, admission?.receipt);
        }
        if (hasUnsupportedWeeklyFormat(task)) throw new Error('unsupportedFormat');
        if (
          encodedPriority !== intent.expectedPriorityToken ||
          !deepEqual(getPriorityTokenFields(task, 'active'), shownPriority)
        ) {
          throw new Error('staleTask');
        }
        return (identity) => {
          const weeklyOutcome = preparePriorityOutcome(
            task,
            intent.priority,
            identity,
            requestId,
          );
          return TaskSharedActions.updateTask({
            task: { id: task.id, changes: weeklyOutcome.fields },
            weeklyOutcome,
            ...(admission && { weeklyCommandReceipt: admission.receipt }),
          });
        };
      },
      (action) => {
        store.dispatch(action);
      },
      admission,
      intent.kind !== 'setPriority',
    );
    if (!committed) throw new Error('staleTask');
    return committed;
  }

  private async _setReturnReason(
    command: ReturnReasonCommand,
    store: Store<RootState>,
    admission?: ActiveCommandAdmission,
  ): Promise<{ opId: string }> {
    const active = store.selectSignal(selectTaskFeatureState);
    const committed = await acceptWeeklyTaskWrite(
      this._injector,
      this._injector.get(WEEKLY_TASK_WRITE_ENABLED),
      (archives) => {
        if (!archives) throw new Error('incompleteSnapshot');
        return prepareWeeklyReturnReason(
          command,
          active,
          archives,
          this._encodeOverviewToken,
          admission?.receipt,
        );
      },
      (action) => {
        store.dispatch(action);
      },
      admission,
      true,
    );
    if (!committed) throw new Error('staleTask');
    return committed;
  }

  private async _reopenFromArchive(
    command: ArchiveReopenCommand,
    store: Store<RootState>,
    admission?: ActiveCommandAdmission,
  ): Promise<{ opId: string }> {
    const active = store.selectSignal(selectTaskFeatureState);
    const committed = await acceptWeeklyTaskWrite(
      this._injector,
      this._injector.get(WEEKLY_TASK_WRITE_ENABLED),
      async (archives) => {
        if (!archives) throw new Error('incompleteSnapshot');
        const shown = active();
        const prepare = await prepareArchiveReopen(
          command,
          shown,
          archives,
          getWeeklyOverviewTime(this._clock.nowInterval()),
          this._encodeOverviewToken,
          admission?.receipt,
        );
        return (identity, time) => {
          if (active() !== shown) throw new Error('staleTask');
          return prepare(identity, time);
        };
      },
      (action) => {
        store.dispatch(action);
      },
      admission,
      true,
    );
    if (!committed) throw new Error('staleTask');
    return committed;
  }

  resumeArchiveReopen(
    opId: string,
    clientId: string,
    isCurrent: () => boolean,
  ): Promise<void> {
    return resumeLocalArchiveReopen(this._injector, opId, clientId, isCurrent).catch(
      () => {
        throw new WeeklyRestoreArchivePending();
      },
    );
  }

  async executeNativeLifecycle(
    shownTask: Task,
    isDone: boolean,
    options?: NativeLifecycleOptions & { readonly autoChildren?: readonly Task[] },
  ): Promise<void> {
    const { autoChildren, observeAutoClose, source } = options ?? {};
    await this._acceptNative(
      shownTask,
      (task, store) => {
        if (task.weeklyPlanning === undefined) throw new Error('staleTask');
        if (autoChildren && !this._sameAutoCloseChildren(store, task, autoChildren)) {
          throw new Error('staleTask');
        }
        // A duplicate on this exact branch settles without a new write.
        if (task.isDone === isDone) return null;
        return prepareActiveLifecycle(
          task,
          { kind: isDone ? 'close' : 'reopen' },
          undefined,
          undefined,
          autoChildren ? 'auto' : 'manual',
        );
      },
      {
        observeAutoClose,
        context: source === 'task-row' && !autoChildren ? 'native-lifecycle' : undefined,
      },
    );
  }

  async executeNativeCancel(shownTask: Task, reason: string): Promise<void> {
    await this._acceptNative(shownTask, (task) =>
      prepareActiveLifecycle(task, { kind: 'cancel', reason }),
    );
  }

  async executeNativeDoneDateEdit(shownTask: Task, doneOn: number): Promise<void> {
    const shownOrigin = getDoneDateOrigin(shownTask);
    await this._acceptNative(shownTask, (task) => {
      if (!deepEqual(getDoneDateOrigin(task), shownOrigin)) throw new Error('staleTask');
      return ({ clientId, opId, acceptedAtUtc }) => {
        const operation = { clientId, opId };
        const doneDate = prepareDoneDateOrigin(task, doneOn, operation);
        const weeklyOutcome: WeeklyDoneDateOutcome = {
          kind: 'editDoneOn',
          origin: 'manual',
          taskId: task.id,
          operation,
          acceptedAtUtc,
          fields: { weeklyFieldOrigins: { doneDate } },
        };
        return TaskSharedActions.updateTask({
          task: { id: task.id, changes: doneDateChanges(doneDate) },
          weeklyOutcome,
        });
      };
    });
  }

  private async _acceptNative(
    shownTask: Task,
    prepare: (task: Task, store: Store<RootState>) => PrepareWeeklyAction | null,
    options?: { observeAutoClose?: ObserveNativeAutoClose; context?: 'native-lifecycle' },
  ): Promise<void> {
    const writeEnabled = this._injector.get(WEEKLY_TASK_WRITE_ENABLED);
    const store = this._injector.get<Store<RootState>>(Store);
    const readTask = this._readActiveTask(store, shownTask.id);
    const shownToken = getWeeklyToken(shownTask, 'active');
    await acceptWeeklyTaskWrite(
      this._injector,
      writeEnabled,
      () => {
        const task = readTask();
        if (!deepEqual(getWeeklyToken(task, 'active'), shownToken)) {
          throw new Error('staleTask');
        }
        return prepare(task, store);
      },
      (action) => {
        dispatchObservingAutoClose(
          action,
          (value) => {
            store.dispatch(value);
          },
          options?.observeAutoClose,
        );
      },
      undefined,
      true,
      { context: options?.context },
    );
  }

  private _sameAutoCloseChildren(
    store: Store<RootState>,
    parent: Task,
    expected: readonly Task[],
  ): boolean {
    const { entities } = store.selectSignal(selectTaskFeatureState)();
    return (
      deepEqual(
        parent.subTaskIds,
        expected.map(({ id }) => id),
      ) &&
      expected.every((shown) => {
        const child = entities[shown.id];
        return (
          child?.parentId === parent.id &&
          deepEqual(getWeeklyToken(child, 'active'), getWeeklyToken(shown, 'active'))
        );
      })
    );
  }

  private _readActiveTask(store: Store<RootState>, taskId: string): () => Task {
    const active = store.selectSignal(selectTaskFeatureState);
    return () => {
      const { entities, isDataLoaded } = active();
      if (!isDataLoaded) throw new Error('incompleteSnapshot');
      const task = Object.hasOwn(entities, taskId) ? entities[taskId] : undefined;
      if (!task) throw new Error('missingTask');
      return task;
    };
  }
}
