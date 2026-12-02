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
import {
  getDeferredActions,
  getIsApplyingRemoteOps,
} from '../../../op-log/capture/operation-capture.meta-reducer';
import { LockAcquisitionTimeoutError } from '../../../op-log/core/errors/sync-errors';
import { LOCK_NAMES } from '../../../op-log/core/operation-log.const';
import { LockService } from '../../../op-log/sync/lock.service';
import { OperationWriteFlushService } from '../../../op-log/sync/operation-write-flush.service';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import { uuidv7 } from '../../../util/uuid-v7';
import { archiveTasks } from '../../archive/weekly-restore-archive';
import { selectTaskFeatureState } from '../store/task.selectors';
import type { Task } from '../task.model';
import { getProductWeek } from './week-calendar';
import {
  activeLifecycleChanges,
  type WeeklyActiveOutcome,
} from './weekly-active-outcome';
import { dispatchAndConfirm } from './weekly-batch-capture';
import type { WeeklyBatchIdentity } from './weekly-batch-outcome';
import {
  encodeLifecycle,
  getWeeklyOverviewTime,
  projectWeeklyOverview,
  type WeeklyOverviewSources,
} from './weekly-task-overview';
import {
  getWeeklyToken,
  prepareWeeklyTransition,
  type ActiveWeeklyIntent,
  type WeeklyTime,
} from './weekly-task-state';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { createWeeklyOverviewTokenEncoder } from './weekly-overview-token';

type ActiveLifecycleCommand = ActiveWeeklyIntent & {
  taskId: string;
  requestId: string;
  expectedToken: string;
};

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
    prepare: (identity: WeeklyBatchIdentity, time: WeeklyTime) => Action,
    dispatch: (action: Action) => void,
  ): Promise<void> {
    await this._accept(writeEnabled, prepare, dispatch);
  }

  async executeActiveLifecycle(
    command: ActiveLifecycleCommand,
  ): Promise<{ opId: string }> {
    const writeEnabled = this._injector.get(WEEKLY_TASK_WRITE_ENABLED);
    if (!writeEnabled) throw new Error('Weekly task writes are disabled');

    const { taskId, requestId, expectedToken, ...requested } = command;
    const intent =
      requested.kind === 'plan'
        ? { ...requested, week: { ...requested.week } }
        : requested;
    const store = this._injector.get(Store);
    const active = store.selectSignal(selectTaskFeatureState);
    const readTask = (): Task | undefined => {
      const { entities, isDataLoaded } = active();
      if (!isDataLoaded) throw new Error('incompleteSnapshot');
      return Object.hasOwn(entities, taskId) ? entities[taskId] : undefined;
    };
    const shownTask = readTask();
    if (!shownTask) throw new Error('missingTask');
    // HMAC is asynchronous. Compare its exact input to the live token under the lock.
    const shownToken = getWeeklyToken(shownTask, 'active');
    const encodedToken = await encodeLifecycle(this._encodeOverviewToken, shownToken);

    return this._accept(
      writeEnabled,
      ({ clientId, opId }, time) => {
        const task = readTask();
        if (!task) throw new Error('missingTask');
        const currentToken = getWeeklyToken(task, 'active');
        if (encodedToken !== expectedToken || !deepEqual(currentToken, shownToken)) {
          throw new Error('staleTask');
        }
        if (
          intent.kind === 'plan' &&
          !deepEqual(intent.week, getProductWeek(time.nowUtc))
        ) {
          throw new Error('staleWeek');
        }

        const result = prepareWeeklyTransition(task, intent, {
          kind: 'manual',
          operation: { clientId, opId },
          requestId,
          expectedToken: currentToken,
          time,
        });
        if (!result.ok) throw new Error(result.error);
        const { fields } = result.value;
        if (!fields.weeklyPlanning) throw new Error('Missing prepared weekly planning');
        const weeklyOutcome: WeeklyActiveOutcome = {
          ...result.value,
          kind: intent.kind,
          origin: 'manual',
          fields: { ...fields, weeklyPlanning: fields.weeklyPlanning },
          ...(fields.isDone && {
            reminderCleanup: {
              remindAt: typeof task.remindAt === 'number',
              deadlineRemindAt: typeof task.deadlineRemindAt === 'number',
            },
          }),
        };
        return TaskSharedActions.updateTask({
          task: { id: taskId, changes: activeLifecycleChanges(weeklyOutcome.fields) },
          weeklyOutcome,
        });
      },
      (action) => {
        store.dispatch(action);
      },
    );
  }

  private async _accept(
    writeEnabled: boolean,
    prepare: (identity: WeeklyBatchIdentity, time: WeeklyTime) => Action,
    dispatch: (action: Action) => void,
  ): Promise<{ opId: string }> {
    if (!writeEnabled) throw new Error('Weekly task writes are disabled');

    for (let attempt = 0; attempt < 5; attempt++) {
      await this._flush.flushPendingWrites();
      const committed = await this._locks.request(LOCK_NAMES.OPERATION_LOG, async () => {
        if (this._flush.hasPendingWrites()) return false;
        const clientId = await this._clientIds.loadCommittedClientId();
        // Another local writer can enter capture during the IndexedDB read.
        // Leave the lock before flushing it, so it can finish its own write.
        if (this._flush.hasPendingWrites()) return false;
        if (getIsApplyingRemoteOps() || getDeferredActions().length > 0) {
          throw new Error('Weekly task write is unavailable during remote apply');
        }
        if (!clientId) throw new Error('Weekly task write has no committed client');
        const interval = this._clock.nowInterval();
        if (!interval) throw new Error('Weekly task write needs fresh server time');
        const acceptedAtUtc = interval.lowerUtc;
        const identity = { clientId, opId: uuidv7(), acceptedAtUtc };
        const action = prepare(identity, { nowUtc: acceptedAtUtc, interval });
        await dispatchAndConfirm(action, dispatch);
        return { opId: identity.opId };
      });
      if (committed) return committed;
    }
    throw new Error('Could not admit the weekly task write ahead of pending writes');
  }
}
