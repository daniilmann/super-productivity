import type { Injector } from '@angular/core';
import { Capacitor } from '@capacitor/core';
import type { Action } from '@ngrx/store';
import { ArchiveDbAdapter } from '../../../core/persistence/archive-db-adapter.service';
import { CapacitorPlatformService } from '../../../core/platform/capacitor-platform.service';
import { ClientIdService } from '../../../core/util/client-id.service';
import { getIsApplyingRemoteOps } from '../../../op-log/capture/operation-capture.meta-reducer';
import { OperationCaptureService } from '../../../op-log/capture/operation-capture.service';
import { getPhantomChangeRisk } from '../../../op-log/capture/phantom-change-guard.util';
import { LOCK_NAMES } from '../../../op-log/core/operation-log.const';
import { finishLocalArchiveReopen } from '../../../op-log/persistence/local-weekly-restore';
import { OperationLogStoreService } from '../../../op-log/persistence/operation-log-store.service';
import { WeeklyOpsFreshness } from '../../../op-log/persistence/weekly-ops-freshness.service';
import { LockService } from '../../../op-log/sync/lock.service';
import { OperationWriteFlushService } from '../../../op-log/sync/operation-write-flush.service';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { uuidv7 } from '../../../util/uuid-v7';
import {
  readRestoreArchives,
  type RestoreArchives,
} from '../../archive/weekly-restore-archive';
import type { PrepareWeeklyAction } from './prepare-weekly-active-lifecycle';
import { dispatchAndConfirm } from './weekly-batch-capture';
import type { WeeklyCommandReceipt } from './weekly-command-receipt';
import { isReturnReasonUpdate } from './weekly-return-reason-outcome';
import { isAcceptedRestoreAction } from './weekly-restore-action';
import { readWeeklyBarrier } from './weekly-shared-barrier';

export interface ActiveCommandAdmission {
  readonly clientId: string;
  readonly receipt: WeeklyCommandReceipt;
  readonly isCurrent: () => boolean;
}

export const acceptWeeklyTaskWrite = async (
  injector: Injector,
  writeEnabled: boolean,
  readCurrent: (
    archives?: RestoreArchives,
  ) => PrepareWeeklyAction | null | Promise<PrepareWeeklyAction>,
  dispatch: (action: Action) => void,
  admission?: ActiveCommandAdmission,
  requireArchives = false,
  { context }: { readonly context?: 'native-lifecycle' } = {},
): Promise<{ opId: string } | null> => {
  if (!writeEnabled) throw new Error('Weekly task writes are disabled');

  const hasSharedBarrier = await readWeeklyBarrier();
  const hasBarrier = (): boolean => {
    switch (context) {
      case undefined:
        return hasSharedBarrier();
      case 'native-lifecycle': {
        if (hasSharedBarrier()) return true;
        const platform = injector.get(CapacitorPlatformService);
        return (
          platform.platform === 'android' &&
          platform.isNative &&
          !platform.isLegacyAndroidWebView &&
          Capacitor.isPluginAvailable('SafBridge')
        );
      }
      default:
        return false;
    }
  };
  const clientIds = injector.get(ClientIdService);
  const flush = injector.get(OperationWriteFlushService);
  const clock = injector.get(ServerClock);
  const locks = injector.get(LockService);
  const log = injector.get(OperationLogStoreService);
  const freshness = injector.get(WeeklyOpsFreshness);
  const capture = injector.get(OperationCaptureService);

  for (let attempt = 0; attempt < 5; attempt++) {
    if (!hasBarrier()) throw new Error('Weekly task write has no shared barrier');
    await flush.flushPendingWrites();
    if (!hasBarrier()) throw new Error('Weekly task write has no shared barrier');
    const acceptCurrent = async (): Promise<{ opId: string } | false | null> => {
      if (flush.hasPendingWrites()) return false;
      const archives = requireArchives
        ? await readRestoreArchives(injector.get(ArchiveDbAdapter)).catch(() => {
            throw new Error('incompleteSnapshot');
          })
        : undefined;
      const basis = freshness.installedBasis;
      const clientId = await clientIds.loadCommittedClientId();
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
      if (flush.hasPendingWrites()) return false;
      if (getIsApplyingRemoteOps() || getPhantomChangeRisk(capture)) {
        throw new Error('Weekly task write has unsettled changes');
      }
      const preparation = readCurrent(archives);
      const prepare = preparation instanceof Promise ? await preparation : preparation;
      if (flush.hasPendingWrites()) return false;
      if (
        basis !== freshness.installedBasis ||
        getIsApplyingRemoteOps() ||
        getPhantomChangeRisk(capture) ||
        !hasBarrier()
      ) {
        throw new Error('weeklyTaskUnavailable');
      }
      if (!prepare) return null;
      const interval = clock.nowInterval();
      if (!interval) throw new Error('Weekly task write needs fresh server time');
      const acceptedAtUtc = interval.lowerUtc;
      const identity = { clientId, opId: uuidv7(), acceptedAtUtc };
      const action = prepare(identity, { nowUtc: acceptedAtUtc, interval });
      if (admission && (admission.clientId !== clientId || !admission.isCurrent())) {
        throw new Error('weeklyTaskUnavailable');
      }
      await dispatchAndConfirm(action, dispatch);
      if (isAcceptedRestoreAction(action) || isReturnReasonUpdate(action.type, action)) {
        await finishLocalArchiveReopen(injector, identity.opId);
      }
      return { opId: identity.opId };
    };
    const committed = await locks.request(LOCK_NAMES.OPERATION_LOG, () =>
      requireArchives
        ? locks.request(LOCK_NAMES.TASK_ARCHIVE, acceptCurrent)
        : acceptCurrent(),
    );
    if (committed !== false) return committed;
  }
  throw new Error('Could not admit the weekly task write ahead of pending writes');
};
