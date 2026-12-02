import { inject, Injectable, Injector } from '@angular/core';
import { type Action, Store } from '@ngrx/store';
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
import { uuidv7 } from '../../../util/uuid-v7';
import { archiveTasks } from '../../archive/weekly-restore-archive';
import { selectTaskFeatureState } from '../store/task.selectors';
import { dispatchAndConfirm } from './weekly-batch-capture';
import type { WeeklyBatchIdentity } from './weekly-batch-outcome';
import {
  getWeeklyOverviewTime,
  projectWeeklyOverview,
  type WeeklyOverviewSources,
} from './weekly-task-overview';
import type { WeeklyTime } from './weekly-task-state';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { createWeeklyOverviewTokenEncoder } from './weekly-overview-token';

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
    const readSources = async (): Promise<WeeklyOverviewSources> => {
      const archive = this._injector.get(ArchiveDbAdapter);
      const [young, old] = await Promise.allSettled([
        archive.loadArchiveYoung(),
        archive.loadArchiveOld(),
      ]);
      return this._readOverviewSources(
        young.status === 'fulfilled' ? archiveTasks(young.value) : undefined,
        old.status === 'fulfilled' ? archiveTasks(old.value) : undefined,
      );
    };

    const sources =
      restoreTaskId === undefined
        ? await readSources()
        : await this._locks
            .request(LOCK_NAMES.TASK_ARCHIVE, readSources)
            .catch((error: unknown) => {
              if (!(error instanceof LockAcquisitionTimeoutError)) throw error;
              return this._readOverviewSources(undefined, undefined);
            });
    return projectWeeklyOverview(
      sources,
      { restoreTaskId },
      this._injector.get(WEEKLY_TASK_WRITE_ENABLED),
      this._encodeOverviewToken,
    );
  }

  private async _readOverviewSources(
    young: WeeklyOverviewSources['young'],
    old: WeeklyOverviewSources['old'],
  ): Promise<WeeklyOverviewSources> {
    const store = this._injector.get(Store);
    const { ids, entities, isDataLoaded } = await firstValueFrom(
      store.select(selectTaskFeatureState),
    );
    return {
      active: { ids, entities, isDataLoaded },
      young,
      old,
      time: getWeeklyOverviewTime(this._clock.nowInterval()),
    };
  }

  async accept(
    writeEnabled: boolean,
    prepare: (identity: WeeklyBatchIdentity, time: WeeklyTime) => Action,
    dispatch: (action: Action) => void,
  ): Promise<void> {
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
        return true;
      });
      if (committed) return;
    }
    throw new Error('Could not admit the weekly task write ahead of pending writes');
  }
}
