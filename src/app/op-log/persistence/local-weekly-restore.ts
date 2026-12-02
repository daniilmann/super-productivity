import type { Injector } from '@angular/core';
import { Store } from '@ngrx/store';
import { deepEqual } from '@sp/sync-core';
import { ArchiveDbAdapter } from '../../core/persistence/archive-db-adapter.service';
import { ClientIdService } from '../../core/util/client-id.service';
import { selectTaskFeatureState } from '../../features/tasks/store/task.selectors';
import { WeeklyRestoreArchivePending } from '../../features/tasks/weekly-planning/weekly-restore-action';
import { readReturnReasonOperation } from '../../features/tasks/weekly-planning/weekly-return-reason-outcome';
import { readWeeklyBarrier } from '../../features/tasks/weekly-planning/weekly-shared-barrier';
import { LOCK_NAMES } from '../core/operation-log.const';
import { ActionType, type OperationLogEntry } from '../core/operation.types';
import { LockService } from '../sync/lock.service';
import { OperationLogStoreService } from './operation-log-store.service';

const finish = async (
  log: OperationLogStoreService,
  archive: ArchiveDbAdapter,
  entry: OperationLogEntry,
): Promise<void> => {
  try {
    await archive.applyWeeklyRestore({ op: entry.op, mode: 'checkpoint' });
    await log.markApplied([entry.seq]);
  } catch {
    throw new WeeklyRestoreArchivePending();
  }
};

// Admission already owns both locks when capture returns the committed row.
export const finishLocalArchiveReopen = async (
  injector: Injector,
  opId: string,
): Promise<void> => {
  const log = injector.get(OperationLogStoreService);
  const entry = await log.getOpById(opId).catch(() => undefined);
  if (!entry || entry.source !== 'local') throw new WeeklyRestoreArchivePending();
  await finish(log, injector.get(ArchiveDbAdapter), entry);
};

export const resumeLocalArchiveReopen = async (
  injector: Injector,
  opId: string,
  clientId: string,
  isCurrent: () => boolean,
): Promise<void> => {
  const hasBarrier = await readWeeklyBarrier();
  const locks = injector.get(LockService);
  const log = injector.get(OperationLogStoreService);
  await locks.request(LOCK_NAMES.OPERATION_LOG, async () => {
    const entry = await log.getOpById(opId);
    if (!entry) throw new WeeklyRestoreArchivePending();
    const updatesReason = !!readReturnReasonOperation(entry.op);
    if (entry.op.actionType !== ActionType.TASK_SHARED_RESTORE && !updatesReason) return;
    const currentClient = await injector.get(ClientIdService).loadCommittedClientId();
    if (
      !isCurrent() ||
      !hasBarrier() ||
      clientId !== currentClient ||
      entry.op.clientId !== clientId ||
      entry.source !== 'local'
    ) {
      throw new Error('weeklyTaskUnavailable');
    }
    if (entry.applicationStatus === 'applied') return;
    if (
      entry.applicationStatus !== 'archive_pending' &&
      !(updatesReason && entry.applicationStatus === 'failed')
    )
      throw new WeeklyRestoreArchivePending();
    await locks.request(LOCK_NAMES.TASK_ARCHIVE, async () => {
      const archive = injector.get(ArchiveDbAdapter);
      if (updatesReason) {
        if (!isCurrent() || !hasBarrier()) throw new WeeklyRestoreArchivePending();
        await finish(log, archive, entry);
        return;
      }
      const { application } = await archive.readLocalRestoreCheckpoint(entry);
      const { entities, isDataLoaded } = injector
        .get(Store)
        .selectSignal(selectTaskFeatureState)();
      const root = application.byId[application.rootId].active;
      if (
        !isCurrent() ||
        !hasBarrier() ||
        !isDataLoaded ||
        root.kind !== 'set' ||
        !deepEqual(
          entities[application.rootId]?.weeklyPlanning,
          root.task.weeklyPlanning,
        ) ||
        Object.entries(application.byId).some(([id, { active }]) => {
          if (active.kind !== 'set') return false;
          const current = entities[id];
          return current?.id !== id || current.parentId !== active.task.parentId;
        })
      ) {
        throw new WeeklyRestoreArchivePending();
      }
      await finish(log, archive, entry);
    });
  });
};
