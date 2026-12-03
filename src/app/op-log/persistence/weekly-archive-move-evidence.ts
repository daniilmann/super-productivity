import { deepEqual } from '@sp/sync-core';
import type { ArchiveMoveApplication } from '../apply/archive-move-reparent';
import type { Operation } from '../core/operation.types';
import { OPS_INDEXES, STORE_NAMES } from './db-keys.const';
import type { OpLogDbAdapter } from './op-log-db-adapter';
import {
  decodeStoredEntry,
  type StoredOperationLogEntry,
} from './operation-log-store-rows';
import {
  archiveMoveRootKey,
  assertRestoreRow,
  createRestoreEvidence,
  identifyRestore,
  invalidRestoreEvidence,
  requireRestoreEvidence,
} from './weekly-restore-evidence';

export interface VerifiedArchiveMove {
  op: Operation;
  application: ArchiveMoveApplication;
  completed: boolean;
}

// A root lookup is for a later restore. An operation lookup also covers the
// archive-only retry before the host marks that operation applied.
const readArchiveMove =
  (db: OpLogDbAdapter, ensureInit: () => Promise<void>) =>
  async (
    source: Operation | string,
    direct?: ArchiveMoveApplication,
  ): Promise<VerifiedArchiveMove | undefined> => {
    await ensureInit();
    const opId =
      typeof source === 'string'
        ? await db.get<string>(STORE_NAMES.META, archiveMoveRootKey(source))
        : source.id;
    if (!opId) return undefined;
    const row = await db.getFromIndex<StoredOperationLogEntry>(
      STORE_NAMES.OPS,
      OPS_INDEXES.BY_ID,
      opId,
    );
    if (typeof source === 'string' && (!row || row.applicationStatus !== 'applied'))
      return undefined;
    const op = typeof source === 'string' && row ? decodeStoredEntry(row).op : source;
    if (typeof op === 'string') return undefined;
    const identity = await identifyRestore(op);
    return db.transaction(
      [STORE_NAMES.META],
      direct ? 'readwrite' : 'readonly',
      async (tx) => {
        const previous = await tx.get<unknown>(STORE_NAMES.META, identity.key);
        if (previous === undefined) {
          if (!direct) return undefined;
          await tx.put(
            STORE_NAMES.META,
            createRestoreEvidence(op, identity, direct),
            identity.key,
          );
          return { op, application: direct, completed: false };
        }
        const { application, seq, completed } = requireRestoreEvidence(
          previous,
          op,
          identity,
        );
        if (!('kind' in application) || application.kind !== 'archiveMove')
          throw invalidRestoreEvidence();
        if (seq !== null) {
          if (
            !row ||
            row.seq !== seq ||
            row.rejectedAt !== undefined ||
            row.reducerRejectedAt !== undefined
          )
            throw invalidRestoreEvidence();
          assertRestoreRow(row, identity);
        }
        if (direct && !deepEqual(direct, application)) throw invalidRestoreEvidence();
        if (
          typeof source === 'string' &&
          (seq === null ||
            !completed.young ||
            !application.roots.some(({ id }) => id === source))
        )
          return undefined;
        return {
          op,
          application,
          completed: completed.young,
        };
      },
    );
  };

const completeArchiveMove = async (
  db: OpLogDbAdapter,
  { op, application }: VerifiedArchiveMove,
): Promise<void> => {
  const identity = await identifyRestore(op);
  await db.transaction([STORE_NAMES.META], 'readwrite', async (tx) => {
    const stored = requireRestoreEvidence(
      await tx.get<unknown>(STORE_NAMES.META, identity.key),
      op,
      identity,
    );
    if (!deepEqual(stored.application, application)) throw invalidRestoreEvidence();
    if (stored.completed.young) return;
    await tx.put(
      STORE_NAMES.META,
      { ...stored, completed: { young: true, old: true } },
      identity.key,
    );
  });
};

export const archiveMovePersistence = (
  db: OpLogDbAdapter,
  ensureInit: () => Promise<void>,
): {
  read: ReturnType<typeof readArchiveMove>;
  complete: (result: VerifiedArchiveMove) => Promise<void>;
} => ({
  read: readArchiveMove(db, ensureInit),
  complete: (result: VerifiedArchiveMove) => completeArchiveMove(db, result),
});
