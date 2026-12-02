import { inject, Injectable, Injector } from '@angular/core';
import { type Action, Store } from '@ngrx/store';
import { deepEqual } from '@sp/sync-core';
import type {
  WeeklyTaskOverview,
  WeeklyTaskOverviewQuery,
} from '@super-productivity/plugin-api';
import { firstValueFrom } from 'rxjs';
import { ArchiveDbAdapter } from '../../../core/persistence/archive-db-adapter.service';
import { ClientIdService } from '../../../core/util/client-id.service';
import { getIsApplyingRemoteOps } from '../../../op-log/capture/operation-capture.meta-reducer';
import { OperationCaptureService } from '../../../op-log/capture/operation-capture.service';
import { getPhantomChangeRisk } from '../../../op-log/capture/phantom-change-guard.util';
import { LockAcquisitionTimeoutError } from '../../../op-log/core/errors/sync-errors';
import { LOCK_NAMES } from '../../../op-log/core/operation-log.const';
import { OperationLogStoreService } from '../../../op-log/persistence/operation-log-store.service';
import { WeeklyOpsFreshness } from '../../../op-log/persistence/weekly-ops-freshness.service';
import { LockService } from '../../../op-log/sync/lock.service';
import { OperationWriteFlushService } from '../../../op-log/sync/operation-write-flush.service';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import type { RootState } from '../../../root-store/root-state';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import { uuidv7 } from '../../../util/uuid-v7';
import { archiveTasks, readRestoreArchives } from '../../archive/weekly-restore-archive';
import { selectTaskFeatureState } from '../store/task.selectors';
import type { Task } from '../task.model';
import { getProductWeek } from './week-calendar';
import {
  activeLifecycleChanges,
  type WeeklyActiveOutcome,
  type WeeklyDoneDateOutcome,
} from './weekly-active-outcome';
import {
  dispatchObservingAutoClose,
  type ObserveNativeAutoClose,
} from './native-auto-close-dispatch';
import { dispatchAndConfirm } from './weekly-batch-capture';
import type { WeeklyBatchIdentity } from './weekly-batch-outcome';
import type { WeeklyCommandReceipt } from './weekly-command-receipt';
import {
  doneDateChanges,
  getDoneDateOrigin,
  prepareDoneDateOrigin,
} from './weekly-task-done-date';
import {
  encodeLifecycle,
  getWeeklyOverviewTime,
  projectWeeklyOverview,
  type WeeklyOverviewSources,
} from './weekly-task-overview';
import {
  getWeeklyToken,
  isCalendarWeek,
  prepareWeeklyTransition,
  type ActiveWeeklyIntent,
  type WeeklyTime,
} from './weekly-task-state';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { readWeeklyBarrier } from './weekly-shared-barrier';
import { createWeeklyOverviewTokenEncoder } from './weekly-overview-token';

type ActiveLifecycleCommand = ActiveWeeklyIntent & {
  taskId: string;
  requestId: string;
  expectedToken: string;
};

type PrepareWeeklyAction = (identity: WeeklyBatchIdentity, time: WeeklyTime) => Action;

interface ActiveCommandAdmission {
  readonly clientId: string;
  readonly receipt: WeeklyCommandReceipt;
  readonly isCurrent: () => boolean;
}

@Injectable({ providedIn: 'root' })
export class WeeklyTaskService {
  private readonly _clientIds = inject(ClientIdService);
  private readonly _clock = inject(ServerClock);
  private readonly _locks = inject(LockService);
  private readonly _flush = inject(OperationWriteFlushService);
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
    await this._accept(writeEnabled, readCurrent, dispatch);
  }

  async executeActiveLifecycle(
    command: ActiveLifecycleCommand,
    admission?: ActiveCommandAdmission,
  ): Promise<{ opId: string }> {
    const writeEnabled = this._injector.get(WEEKLY_TASK_WRITE_ENABLED);
    if (!writeEnabled) throw new Error('Weekly task writes are disabled');

    const { taskId, requestId, expectedToken, ...requested } = command;
    const intent =
      requested.kind === 'plan'
        ? { ...requested, week: { ...requested.week } }
        : requested;
    if (intent.kind === 'plan' && !isCalendarWeek(intent.week)) {
      throw new Error('invalidInput');
    }
    const store = this._injector.get<Store<RootState>>(Store);
    const readTask = this._readActiveTask(store, taskId);
    // HMAC is asynchronous. Compare its exact input to the live token under the lock.
    const shownToken = getWeeklyToken(readTask(), 'active');
    const encodedToken = await encodeLifecycle(this._encodeOverviewToken, shownToken);

    const committed = await this._accept(
      writeEnabled,
      () => {
        const task = readTask();
        if (
          encodedToken !== expectedToken ||
          !deepEqual(getWeeklyToken(task, 'active'), shownToken)
        ) {
          throw new Error('staleTask');
        }
        return this._prepareActiveLifecycle(task, intent, requestId, admission);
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

  async executeNativeLifecycle(
    shownTask: Task,
    isDone: boolean,
    options?: {
      observeAutoClose?: ObserveNativeAutoClose;
      autoChildren?: readonly Task[];
    },
  ): Promise<void> {
    await this._acceptNative(
      shownTask,
      (task, store) => {
        if (task.weeklyPlanning === undefined) throw new Error('staleTask');
        const autoChildren = options?.autoChildren;
        if (autoChildren && !this._sameAutoCloseChildren(store, task, autoChildren)) {
          throw new Error('staleTask');
        }
        // A duplicate on this exact branch settles without a new write.
        if (task.isDone === isDone) return null;
        return this._prepareActiveLifecycle(
          task,
          { kind: isDone ? 'close' : 'reopen' },
          undefined,
          undefined,
          autoChildren ? 'auto' : 'manual',
        );
      },
      options?.observeAutoClose,
    );
  }

  async executeNativeCancel(shownTask: Task, reason: string): Promise<void> {
    await this._acceptNative(shownTask, (task) =>
      this._prepareActiveLifecycle(task, { kind: 'cancel', reason }),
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
    observeAutoClose?: ObserveNativeAutoClose,
  ): Promise<void> {
    const writeEnabled = this._injector.get(WEEKLY_TASK_WRITE_ENABLED);
    const store = this._injector.get<Store<RootState>>(Store);
    const readTask = this._readActiveTask(store, shownTask.id);
    const shownToken = getWeeklyToken(shownTask, 'active');
    await this._accept(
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
          observeAutoClose,
        );
      },
      undefined,
      true,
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

  private _prepareActiveLifecycle(
    task: Task,
    intent: ActiveWeeklyIntent,
    requestId?: string,
    admission?: ActiveCommandAdmission,
    origin: WeeklyActiveOutcome['origin'] = 'manual',
  ): PrepareWeeklyAction {
    const expectedToken = getWeeklyToken(task, 'active');
    return ({ clientId, opId }, time) => {
      if (
        intent.kind === 'plan' &&
        !deepEqual(intent.week, getProductWeek(time.nowUtc))
      ) {
        throw new Error('staleWeek');
      }
      const result = prepareWeeklyTransition(task, intent, {
        kind: origin,
        operation: { clientId, opId },
        requestId: requestId ?? opId,
        expectedToken,
        time,
      });
      if (!result.ok) throw new Error(result.error);
      const { fields } = result.value;
      if (!fields.weeklyPlanning) throw new Error('Missing prepared weekly planning');
      const weeklyOutcome: WeeklyActiveOutcome = {
        ...result.value,
        kind: intent.kind,
        origin,
        fields: { ...fields, weeklyPlanning: fields.weeklyPlanning },
        ...(fields.isDone && {
          reminderCleanup: {
            remindAt: typeof task.remindAt === 'number',
            deadlineRemindAt: typeof task.deadlineRemindAt === 'number',
          },
        }),
      };
      return TaskSharedActions.updateTask({
        task: { id: task.id, changes: activeLifecycleChanges(weeklyOutcome.fields) },
        weeklyOutcome,
        ...(admission && { weeklyCommandReceipt: admission.receipt }),
      });
    };
  }

  private async _accept(
    writeEnabled: boolean,
    readCurrent: () => PrepareWeeklyAction | null,
    dispatch: (action: Action) => void,
    admission?: ActiveCommandAdmission,
    requireArchives = false,
  ): Promise<{ opId: string } | null> {
    if (!writeEnabled) throw new Error('Weekly task writes are disabled');

    const hasBarrier = await readWeeklyBarrier();
    const log = this._injector.get(OperationLogStoreService);
    const freshness = this._injector.get(WeeklyOpsFreshness);
    const capture = this._injector.get(OperationCaptureService);

    for (let attempt = 0; attempt < 5; attempt++) {
      if (!hasBarrier()) throw new Error('Weekly task write has no shared barrier');
      await this._flush.flushPendingWrites();
      if (!hasBarrier()) throw new Error('Weekly task write has no shared barrier');
      const acceptCurrent = async (): Promise<{ opId: string } | false | null> => {
        if (this._flush.hasPendingWrites()) return false;
        if (requireArchives) {
          await readRestoreArchives(this._injector.get(ArchiveDbAdapter)).catch(() => {
            throw new Error('incompleteSnapshot');
          });
        }
        const basis = freshness.installedBasis;
        const clientId = await this._clientIds.loadCommittedClientId();
        if (!clientId) throw new Error('Weekly task write has no committed client');
        const lastSeq = await log.getLastSeq();
        const prunedThrough = await log.getPrunedThrough();
        const rebuildIncomplete = await log.isRawRebuildIncomplete();

        if (
          rebuildIncomplete ||
          !freshness.isCurrentAt(basis, clientId, lastSeq, prunedThrough)
        ) {
          throw new Error('Weekly task write has no current installed projection');
        }
        // Release the lock so writes captured during the reads can finish before retrying.
        if (this._flush.hasPendingWrites()) return false;
        if (getIsApplyingRemoteOps() || getPhantomChangeRisk(capture)) {
          throw new Error('Weekly task write has unsettled changes');
        }
        const prepare = readCurrent();
        if (!prepare) return null;
        const interval = this._clock.nowInterval();
        if (!interval) throw new Error('Weekly task write needs fresh server time');
        const acceptedAtUtc = interval.lowerUtc;
        const identity = { clientId, opId: uuidv7(), acceptedAtUtc };
        const action = prepare(identity, { nowUtc: acceptedAtUtc, interval });
        if (admission && (admission.clientId !== clientId || !admission.isCurrent())) {
          throw new Error('weeklyTaskUnavailable');
        }
        await dispatchAndConfirm(action, dispatch);
        return { opId: identity.opId };
      };
      const committed = await this._locks.request(LOCK_NAMES.OPERATION_LOG, () =>
        requireArchives
          ? this._locks.request(LOCK_NAMES.TASK_ARCHIVE, acceptCurrent)
          : acceptCurrent(),
      );
      if (committed !== false) return committed;
    }
    throw new Error('Could not admit the weekly task write ahead of pending writes');
  }
}
