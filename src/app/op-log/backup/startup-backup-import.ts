import { inject, Injectable, Injector } from '@angular/core';
import { Store } from '@ngrx/store';
import { TaskTimeSyncService } from '../../features/tasks/task-time-sync.service';
import { WEB_JOURNAL_PROFILE } from '../../imex/sync/web-journal-profile';
import { loadAllData } from '../../root-store/meta/load-all-data.action';
import { TaskSharedActions } from '../../root-store/meta/task-shared.actions';
import {
  ArchiveOperationHandler,
  isArchiveAffectingAction,
} from '../apply/archive-operation-handler.service';
import { HydrationStateService } from '../apply/hydration-state.service';
import { OperationApplierService } from '../apply/operation-applier.service';
import {
  acknowledgeDeferredAction,
  getDeferredActions,
} from '../capture/operation-capture.meta-reducer';
import { isFullStateOpType, OpType } from '../core/operation.types';
import { PersistentAction } from '../core/persistent-action.interface';
import { AppDataComplete } from '../model/model-config';
import { OperationLogStoreService } from '../persistence/operation-log-store.service';
import { OperationWriteFlushService } from '../sync/operation-write-flush.service';
import { processDeferredActions } from '../sync/process-deferred-actions-flush.util';
import {
  assertEmptyStartupJournal,
  StartupRestoreNotEmptyError,
} from './empty-startup-journal';

const isExampleCreate = (action: PersistentAction): boolean =>
  action.type === TaskSharedActions.addTask.type &&
  action.meta.opType === OpType.Create &&
  action.meta.entityType === 'TASK' &&
  'isExampleTask' in action &&
  action.isExampleTask === true;

@Injectable({ providedIn: 'root' })
export class StartupBackupImport {
  private readonly _injector = inject(Injector);
  private readonly _profile = inject(WEB_JOURNAL_PROFILE, { optional: true });
  private readonly _store = inject(Store);
  private readonly _journal = inject(OperationLogStoreService);
  private readonly _flush = inject(OperationWriteFlushService);
  private readonly _hydration = inject(HydrationStateService);
  private readonly _time = inject(TaskTimeSyncService);
  private readonly _archive = inject(ArchiveOperationHandler);

  captureAttempt(): (() => boolean) | undefined {
    return this._profile?.captureReplacementAttempt();
  }

  install(
    data: AppDataComplete,
    stillCurrent: (() => boolean) | undefined,
    persist: (beforeCommit: () => void) => Promise<void>,
  ): Promise<void> {
    return this._flush.flushThenRunExclusive(async () => {
      const release = this._hydration.acquireApplyingRemoteOpsHold();
      let committed = false;
      try {
        await assertEmptyStartupJournal(this._journal);
        await persist(() => {
          // Include tracked time already accepted by the live reducer.
          this._time.flush();
          if (stillCurrent && !stillCurrent()) {
            throw new Error('Journal profile attempt was replaced');
          }
          if (getDeferredActions().some((action) => !isExampleCreate(action))) {
            throw new StartupRestoreNotEmptyError();
          }
        });
        committed = true;
        this._time.flush();
        for (const action of getDeferredActions()) {
          if (isExampleCreate(action)) acknowledgeDeferredAction(action);
        }

        // Effects of loadAllData act on the new baseline and must only be written.
        const overwritten = getDeferredActions();
        this._store.dispatch(loadAllData({ appDataComplete: data }));
        for (const action of overwritten) {
          this._store.dispatch({ ...action, meta: { ...action.meta, isRemote: true } });
        }
      } finally {
        await this._drainAndRelease(release, committed);
      }
    });
  }

  private async _drainAndRelease(release: () => void, committed: boolean): Promise<void> {
    let archiveSeq = 0;
    try {
      for (;;) {
        while (getDeferredActions().length > 0) {
          await processDeferredActions(this._injector, true);
        }
        await this._archive.whenLocalOperationsSettled();
        if (committed) {
          // An archive write can precede its action. Replay the archive suffix
          // in journal order, including later edits to the same entries.
          archiveSeq = await this._restoreArchiveAfter(archiveSeq);
          this._time.flush();
        }
        if (getDeferredActions().length === 0) return;
      }
    } finally {
      release();
    }
  }

  private async _restoreArchiveAfter(seq: number): Promise<number> {
    const entries = (await this._journal.getOpsAfterSeq(seq)).sort(
      (a, b) => a.seq - b.seq,
    );
    const operations = entries
      .filter(
        ({ source, op }) =>
          source === 'local' &&
          !isFullStateOpType(op.opType) &&
          isArchiveAffectingAction({ type: op.actionType }),
      )
      .map(({ op }) => op);
    if (operations.length > 0) {
      const result = await this._injector
        .get(OperationApplierService)
        .applyOperations(operations, {
          skipDeferredLocalActions: true,
          skipReducerDispatch: true,
          remoteApplyWindowAlreadyOpen: true,
        });
      if (result.failedOp || result.appliedOps.length !== operations.length) {
        throw new Error('Startup import could not restore displaced archive changes.');
      }
    }
    return entries.at(-1)?.seq ?? seq;
  }
}
