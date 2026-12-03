import { deepEqual } from '@sp/sync-core';
import { applyReturnReasonToArchive } from '../../features/archive/weekly-return-reason-archive';
import { readReturnReasonOperation } from '../../features/tasks/weekly-planning/weekly-return-reason-outcome';
import {
  archiveTasks,
  removeRestoreIds,
} from '../../features/archive/weekly-restore-archive';
import { WeeklyRestoreReplayError } from '../../features/tasks/weekly-planning/weekly-restore-action';
import { archiveMatchesRestoreInput } from '../../features/tasks/weekly-planning/weekly-restore-plan';
import type { Operation, OperationLogEntry } from '../core/operation.types';
import {
  OPS_INDEXES,
  SINGLETON_KEY,
  STORE_NAMES,
  type ArchiveStoreEntry,
} from './db-keys.const';
import type { OpLogDbAdapter, OpLogTx } from './op-log-db-adapter';
import type { StoredOperationLogEntry } from './operation-log-store-rows';
import {
  assertRestoreRow,
  RETURN_REASON_APPLICATION,
  type ArchiveApplication,
  createRestoreEvidence,
  identifyRestore,
  requireRestoreEvidence,
  RESTORE_PARTS,
  type RestoreArchiveReplay,
  type RestoreEvidence,
  type RestorePart,
} from './weekly-restore-evidence';

const archiveStores = { young: STORE_NAMES.ARCHIVE_YOUNG, old: STORE_NAMES.ARCHIVE_OLD };
type RestoreIdentity = Awaited<ReturnType<typeof identifyRestore>>;

type ArchiveEvidence = RestoreEvidence<ArchiveApplication>;

const hasUnresolvedRestore = ({ application }: ArchiveEvidence): boolean =>
  !('kind' in application) &&
  Object.values(application.byId).some(({ status }) => status === 'unresolved');

const readEvidence = async (
  tx: OpLogTx,
  op: Operation,
  identity: RestoreIdentity,
): Promise<ArchiveEvidence> =>
  requireRestoreEvidence(
    await tx.get<unknown>(STORE_NAMES.META, identity.key),
    op,
    identity,
  );

const readCheckedArchive = async (
  tx: OpLogTx,
  evidence: ArchiveEvidence,
  part: RestorePart,
): Promise<ArchiveStoreEntry | undefined> => {
  const entry = await tx.get<ArchiveStoreEntry>(archiveStores[part], SINGLETON_KEY);
  if (
    !('kind' in evidence.application) &&
    !archiveMatchesRestoreInput(archiveTasks(entry?.data), evidence.application, part)
  ) {
    throw new WeeklyRestoreReplayError('weeklyRestoreArchiveChanged');
  }
  return entry;
};

const saveDirectRestore = async (
  db: OpLogDbAdapter,
  { op, application }: Extract<RestoreArchiveReplay, { mode: 'direct' }>,
  identity: RestoreIdentity,
): Promise<void> => {
  const direct = createRestoreEvidence(op, identity, application);
  await db.transaction([STORE_NAMES.META], 'readwrite', async (tx) => {
    const previous = await tx.get<unknown>(STORE_NAMES.META, identity.key);
    if (previous === undefined) {
      await tx.put(STORE_NAMES.META, direct, identity.key);
      return;
    }
    const evidence = requireRestoreEvidence(previous, op, identity);
    if (
      evidence.completed.old ||
      ('kind' in application && deepEqual(evidence.application, application))
    )
      return;
    if (evidence.seq !== null || !deepEqual(evidence.application, application))
      throw new WeeklyRestoreReplayError('weeklyRestoreEvidenceMismatch');
  });
};

const checkCheckpoint = async (
  tx: OpLogTx,
  op: Operation,
  identity: RestoreIdentity,
  evidence: ArchiveEvidence,
  source?: OperationLogEntry['source'],
): Promise<void> => {
  const row = await tx.getFromIndex<StoredOperationLogEntry>(
    STORE_NAMES.OPS,
    OPS_INDEXES.BY_ID,
    op.id,
  );
  if (
    !row ||
    evidence.seq !== row.seq ||
    (source !== undefined && row.source !== source) ||
    row.rejectedAt !== undefined ||
    row.reducerRejectedAt !== undefined
  )
    throw new WeeklyRestoreReplayError('weeklyRestoreResultMissing');
  assertRestoreRow(row, identity);
  if (
    row.applicationStatus !== 'archive_pending' &&
    row.applicationStatus !== 'failed' &&
    !(
      row.applicationStatus === 'applied' &&
      evidence.completed.old &&
      !hasUnresolvedRestore(evidence)
    )
  )
    throw new WeeklyRestoreReplayError('weeklyRestoreResultMissing');
};

const readRestoreCheckpoint = async (
  db: OpLogDbAdapter,
  entry: OperationLogEntry,
  source: OperationLogEntry['source'],
): Promise<RestoreEvidence> => {
  const identity = await identifyRestore(entry.op);
  return db.transaction([STORE_NAMES.OPS, STORE_NAMES.META], 'readonly', async (tx) => {
    const evidence = await readEvidence(tx, entry.op, identity);
    if (
      'kind' in evidence.application ||
      entry.source !== source ||
      evidence.seq !== entry.seq
    )
      throw new WeeklyRestoreReplayError('weeklyRestoreEvidenceMismatch');
    await checkCheckpoint(tx, entry.op, identity, evidence, source);
    return { ...evidence, application: evidence.application };
  });
};

export const bindReadRestoreCheckpoint =
  (db: OpLogDbAdapter, ensureInit: () => Promise<void>) =>
  async (entry: OperationLogEntry, source = entry.source): Promise<RestoreEvidence> => {
    await ensureInit();
    return readRestoreCheckpoint(db, entry, source);
  };

// Cold recovery can finish a remote reason's reducers before it restores archive
// progress. Its immutable note patch is enough to reconstruct that checkpoint.
const ensureReasonCheckpoint = (
  db: OpLogDbAdapter,
  op: Operation,
  identity: RestoreIdentity,
): Promise<void> =>
  db.transaction([STORE_NAMES.OPS, STORE_NAMES.META], 'readwrite', async (tx) => {
    const previous = await tx.get<unknown>(STORE_NAMES.META, identity.key);
    if (
      previous !== undefined &&
      requireRestoreEvidence(previous, op, identity).seq !== null
    )
      return;
    if (!readReturnReasonOperation(op)) return;
    const row = await tx.getFromIndex<StoredOperationLogEntry>(
      STORE_NAMES.OPS,
      OPS_INDEXES.BY_ID,
      op.id,
    );
    if (!row || row.source !== 'remote')
      throw new WeeklyRestoreReplayError('weeklyRestoreResultMissing');
    const evidence = {
      ...createRestoreEvidence(op, identity, RETURN_REASON_APPLICATION),
      seq: row.seq,
    };
    await checkCheckpoint(tx, op, identity, evidence);
    await tx.put(STORE_NAMES.META, evidence, identity.key);
  });

const preflightRestore = (
  db: OpLogDbAdapter,
  { op, mode }: RestoreArchiveReplay,
  identity: RestoreIdentity,
): Promise<ArchiveEvidence> =>
  db.transaction(
    [STORE_NAMES.OPS, STORE_NAMES.META, ...Object.values(archiveStores)],
    'readonly',
    async (tx) => {
      const evidence = await readEvidence(tx, op, identity);
      if (mode !== 'direct') await checkCheckpoint(tx, op, identity, evidence);
      for (const part of RESTORE_PARTS) {
        if (!evidence.completed[part]) await readCheckedArchive(tx, evidence, part);
      }
      return evidence;
    },
  );

const commitRestorePart = (
  db: OpLogDbAdapter,
  op: Operation,
  identity: RestoreIdentity,
  part: RestorePart,
  expected: ArchiveEvidence,
): Promise<void> => {
  const stores: string[] = [archiveStores[part], STORE_NAMES.META];
  if (expected.seq !== null) stores.push(STORE_NAMES.OPS);
  return db.transaction(stores, 'readwrite', async (tx) => {
    const evidence = await readEvidence(tx, op, identity);
    if (
      evidence.seq !== expected.seq ||
      !deepEqual(evidence.application, expected.application)
    )
      throw new WeeklyRestoreReplayError('weeklyRestoreEvidenceMismatch');
    if (evidence.seq !== null) await checkCheckpoint(tx, op, identity, evidence);
    if (evidence.completed[part]) return;

    const entry = await readCheckedArchive(tx, evidence, part);
    if (entry) {
      const before = archiveTasks(entry.data);
      const { application } = evidence;
      const reason = 'kind' in application && readReturnReasonOperation(op);
      const task =
        'kind' in application
          ? reason
            ? applyReturnReasonToArchive(before, reason)
            : before
          : removeRestoreIds(before, application, part);
      if (task !== before) {
        await tx.put(archiveStores[part], { ...entry, data: { ...entry.data, task } });
      }
    }
    evidence.completed[part] = true;
    await tx.put(STORE_NAMES.META, evidence, identity.key);
  });
};

// The caller holds TASK_ARCHIVE across preflight and both native transactions.
export const applyWeeklyRestoreArchives = async (
  db: OpLogDbAdapter,
  replay: RestoreArchiveReplay,
): Promise<void> => {
  try {
    const identity = await identifyRestore(replay.op);
    if (replay.mode === 'direct') await saveDirectRestore(db, replay, identity);
    else if (readReturnReasonOperation(replay.op))
      await ensureReasonCheckpoint(db, replay.op, identity);
    const evidence = await preflightRestore(db, replay, identity);
    for (const part of RESTORE_PARTS) {
      if (!evidence.completed[part])
        await commitRestorePart(db, replay.op, identity, part, evidence);
    }
    if (hasUnresolvedRestore(evidence))
      throw new WeeklyRestoreReplayError('weeklyRestoreUnresolved');
  } catch (error) {
    if (error instanceof WeeklyRestoreReplayError) throw error;
    throw new WeeklyRestoreReplayError('weeklyRestoreArchiveUnavailable');
  }
};
