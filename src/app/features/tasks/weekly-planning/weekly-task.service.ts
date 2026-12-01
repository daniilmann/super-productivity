import { inject, Injectable } from '@angular/core';
import type { Action } from '@ngrx/store';
import { ClientIdService } from '../../../core/util/client-id.service';
import {
  getDeferredActions,
  getIsApplyingRemoteOps,
} from '../../../op-log/capture/operation-capture.meta-reducer';
import { LOCK_NAMES } from '../../../op-log/core/operation-log.const';
import { LockService } from '../../../op-log/sync/lock.service';
import { OperationWriteFlushService } from '../../../op-log/sync/operation-write-flush.service';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { uuidv7 } from '../../../util/uuid-v7';
import { dispatchAndConfirm } from './weekly-batch-capture';
import type { WeeklyBatchIdentity } from './weekly-batch-outcome';
import type { WeeklyTime } from './weekly-task-state';

@Injectable({ providedIn: 'root' })
export class WeeklyTaskService {
  private readonly _clientIds = inject(ClientIdService);
  private readonly _clock = inject(ServerClock);
  private readonly _locks = inject(LockService);
  private readonly _flush = inject(OperationWriteFlushService);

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
