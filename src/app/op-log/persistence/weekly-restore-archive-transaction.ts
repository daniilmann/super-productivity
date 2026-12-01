import { deepEqual } from '@sp/sync-core';
import {
  archiveTasks,
  removeRestoreIds,
} from '../../features/archive/weekly-restore-archive';
import { WeeklyRestoreReplayError } from '../../features/tasks/weekly-planning/weekly-restore-action';
import { archiveMatchesRestoreInput } from '../../features/tasks/weekly-planning/weekly-restore-plan';
import type { Operation } from '../core/operation.types';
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

const readEvidence = async (
  tx: OpLogTx,
  op: Operation,
  identity: RestoreIdentity,
): Promise<RestoreEvidence> =>
  requireRestoreEvidence(
    await tx.get<unknown>(STORE_NAMES.META, identity.key),
    op,
    identity,
  );

const readCheckedArchive = async (
  tx: OpLogTx,
  evidence: RestoreEvidence,
  part: RestorePart,
): Promise<ArchiveStoreEntry | undefined> => {
  const entry = await tx.get<ArchiveStoreEntry>(archiveStores[part], SINGLETON_KEY);
  if (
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
  await db.transaction([STORE_NAMES.META], 'readwrite', async (tx) => {
    const previous = await tx.get<unknown>(STORE_NAMES.META, identity.key);
    if (previous === undefined) {
      await tx.put(
        STORE_NAMES.META,
        createRestoreEvidence(op, identity, application),
        identity.key,
      );
      return;
    }
    const evidence = requireRestoreEvidence(previous, op, identity);
    if (evidence.completed.old) return;
    if (evidence.seq !== null || !deepEqual(evidence.application, application))
      throw new WeeklyRestoreReplayError('weeklyRestoreEvidenceMismatch');
  });
};

const checkCheckpoint = async (
  tx: OpLogTx,
  op: Operation,
  identity: RestoreIdentity,
  evidence: RestoreEvidence,
): Promise<void> => {
  const row = await tx.getFromIndex<StoredOperationLogEntry>(
    STORE_NAMES.OPS,
    OPS_INDEXES.BY_ID,
    op.id,
  );
  if (
    !row ||
    evidence.seq !== row.seq ||
    (row.applicationStatus !== 'archive_pending' && row.applicationStatus !== 'failed') ||
    row.rejectedAt !== undefined ||
    row.reducerRejectedAt !== undefined
  )
    throw new WeeklyRestoreReplayError('weeklyRestoreResultMissing');
  assertRestoreRow(row, identity);
};

const preflightRestore = (
  db: OpLogDbAdapter,
  { op, mode }: RestoreArchiveReplay,
  identity: RestoreIdentity,
): Promise<RestoreEvidence> =>
  db.transaction(
    [STORE_NAMES.OPS, STORE_NAMES.META, ...Object.values(archiveStores)],
    'readonly',
    async (tx) => {
      const evidence = await readEvidence(tx, op, identity);
      if (mode !== 'direct') await checkCheckpoint(tx, op, identity, evidence);
      if (
        Object.values(evidence.application.byId).some(
          ({ status }) => status === 'unresolved',
        )
      ) {
        throw new WeeklyRestoreReplayError('weeklyRestoreUnresolved');
      }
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
  checkpointSeq: RestoreEvidence['seq'],
): Promise<void> =>
  db.transaction([archiveStores[part], STORE_NAMES.META], 'readwrite', async (tx) => {
    const evidence = await readEvidence(tx, op, identity);
    if (evidence.seq !== checkpointSeq)
      throw new WeeklyRestoreReplayError('weeklyRestoreEvidenceMismatch');
    if (evidence.completed[part]) return;

    const entry = await readCheckedArchive(tx, evidence, part);
    if (entry) {
      const before = archiveTasks(entry.data);
      const task = removeRestoreIds(before, evidence.application, part);
      if (task !== before) {
        await tx.put(archiveStores[part], { ...entry, data: { ...entry.data, task } });
      }
    }
    evidence.completed[part] = true;
    await tx.put(STORE_NAMES.META, evidence, identity.key);
  });

// The caller holds TASK_ARCHIVE across preflight and both native transactions.
export const applyWeeklyRestoreArchives = async (
  db: OpLogDbAdapter,
  replay: RestoreArchiveReplay,
): Promise<void> => {
  try {
    const identity = await identifyRestore(replay.op);
    if (replay.mode === 'direct') await saveDirectRestore(db, replay, identity);
    const evidence = await preflightRestore(db, replay, identity);
    for (const part of RESTORE_PARTS) {
      if (!evidence.completed[part])
        await commitRestorePart(db, replay.op, identity, part, evidence.seq);
    }
  } catch (error) {
    if (error instanceof WeeklyRestoreReplayError) throw error;
    throw new WeeklyRestoreReplayError('weeklyRestoreArchiveUnavailable');
  }
};
