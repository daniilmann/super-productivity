import type { Injector } from '@angular/core';
import { Store } from '@ngrx/store';
import { deepEqual } from '@sp/sync-core';
import { ArchiveDbAdapter } from '../../core/persistence/archive-db-adapter.service';
import { OpLog } from '../../core/log';
import { ClientIdService } from '../../core/util/client-id.service';
import { selectTaskFeatureState } from '../../features/tasks/store/task.selectors';
import {
  hasWeeklyRestoreOutcome,
  WeeklyRestoreArchivePending,
} from '../../features/tasks/weekly-planning/weekly-restore-action';
import type { RestoreApplication } from '../../features/tasks/weekly-planning/weekly-restore-plan';
import { readReturnReasonOperation } from '../../features/tasks/weekly-planning/weekly-return-reason-outcome';
import { readWeeklyBarrier } from '../../features/tasks/weekly-planning/weekly-shared-barrier';
import { LOCK_NAMES } from '../core/operation-log.const';
import {
  ActionType,
  extractActionPayload,
  type Operation,
  type OperationLogEntry,
} from '../core/operation.types';
import type { ArchiveApplication } from './weekly-restore-evidence';
import { LockService } from '../sync/lock.service';
import { ArchiveStoreService } from './archive-store.service';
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

const isAcceptedRestore = (op: Operation): boolean =>
  op.actionType === ActionType.TASK_SHARED_RESTORE &&
  hasWeeklyRestoreOutcome(extractActionPayload(op.payload));

export const readHydrationRestoreApplications = async (
  injector: Injector,
  operations: readonly Operation[],
  entries: ReadonlyMap<string, OperationLogEntry>,
): Promise<ReadonlyMap<string, ArchiveApplication>> => {
  const applications = new Map<string, ArchiveApplication>();
  for (const op of operations) {
    const isMove = op.actionType === ActionType.TASK_SHARED_MOVE_TO_ARCHIVE;
    if (!isMove && !isAcceptedRestore(op)) continue;
    const entry = entries.get(op.id);
    if (!entry || !deepEqual(op, entry.op)) continue;
    try {
      const archive = injector.get(ArchiveStoreService);
      const result = isMove
        ? await archive.archiveMove().read(op)
        : await archive.readRestoreCheckpoint(entry);
      if (result) applications.set(op.id, result.application);
    } catch {
      // Without a verified checkpoint, retain the reducer's original rejection.
    }
  }
  return applications;
};

const hasInstalledRestore = (
  injector: Injector,
  application: RestoreApplication,
): boolean => {
  const { entities, isDataLoaded } = injector
    .get(Store)
    .selectSignal(selectTaskFeatureState)();
  const root = application.byId[application.rootId].active;
  return (
    isDataLoaded &&
    root.kind === 'set' &&
    deepEqual(entities[application.rootId]?.weeklyPlanning, root.task.weeklyPlanning) &&
    Object.entries(application.byId).every(([id, { active }]) => {
      if (active.kind !== 'set') return true;
      const current = entities[id];
      return current?.id === id && current.parentId === active.task.parentId;
    })
  );
};

export const completeHydratedArchiveRestores = async (
  injector: Injector,
  log: OperationLogStoreService,
  coveredSeq: number,
  isCurrent: () => boolean,
): Promise<void> => {
  const pending = (await log.getFailedRemoteOps('localRestore'))
    .filter(
      (entry) =>
        entry.seq <= coveredSeq &&
        entry.source === 'local' &&
        isAcceptedRestore(entry.op),
    )
    .sort((left, right) => left.seq - right.seq);
  if (pending.length === 0) return;
  const locks = injector.get(LockService);
  const archive = injector.get(ArchiveDbAdapter);
  await locks.request(LOCK_NAMES.OPERATION_LOG, () =>
    locks.request(LOCK_NAMES.TASK_ARCHIVE, async () => {
      for (const original of pending) {
        if (!isCurrent()) return;
        const entry = await log.getOpById(original.op.id);
        if (entry?.seq !== original.seq || entry.applicationStatus !== 'archive_pending')
          continue;
        try {
          const { application } = await archive.readLocalRestoreCheckpoint(entry);
          if (isCurrent() && hasInstalledRestore(injector, application))
            await finish(log, archive, entry);
        } catch {
          OpLog.warn('Local restore archive checkpoint remains pending', {
            opId: entry.op.id,
          });
        }
      }
    }),
  );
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
      if (!isCurrent() || !hasBarrier() || !hasInstalledRestore(injector, application)) {
        throw new WeeklyRestoreArchivePending();
      }
      await finish(log, archive, entry);
    });
  });
};
