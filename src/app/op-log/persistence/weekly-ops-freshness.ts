import { isFullStateOpType, OperationLogEntry } from '../core/operation.types';
import { STORE_NAMES } from './db-keys.const';
import { OpLogDbAdapter, OpLogTx } from './op-log-db-adapter';
import { decodeStoredEntry, StoredOperationLogEntry } from './operation-log-store-rows';

const PRUNED_THROUGH_KEY = 'prunedThrough';

const parsePrunedThrough = (value: unknown): number | null => {
  if (value === undefined) return 0;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
};

/** Null means the durable pruning boundary could not be established. */
export const prunedThroughReader =
  (
    adapter: Pick<OpLogDbAdapter, 'get'>,
    ensureReady: () => Promise<void>,
  ): (() => Promise<number | null>) =>
  async () => {
    try {
      await ensureReady();
      return parsePrunedThrough(await adapter.get(STORE_NAMES.META, PRUNED_THROUGH_KEY));
    } catch {
      return null;
    }
  };

/** Track successful cursor deletions in the caller's OPS+META transaction. */
export const deletePrunedOps = async (
  tx: Pick<OpLogTx, 'get' | 'iterate' | 'put'>,
  predicate: (entry: OperationLogEntry) => boolean,
  deletedFullStateOpIds: Set<string>,
): Promise<number> => {
  let deletedCount = 0;
  let maxDeletedSeq = 0;
  await tx.iterate<StoredOperationLogEntry>(STORE_NAMES.OPS, {}, (value, key) => {
    const entry = decodeStoredEntry(value);
    if (!predicate(entry)) return 'continue';
    deletedCount++;
    if (isFullStateOpType(entry.op.opType)) {
      deletedFullStateOpIds.add(entry.op.id);
    }
    // OPS is keyed by its auto-incremented numeric seq.
    maxDeletedSeq = Math.max(maxDeletedSeq, key as number);
    return 'delete';
  });
  if (deletedCount === 0) return 0;

  const previous = parsePrunedThrough(await tx.get(STORE_NAMES.META, PRUNED_THROUGH_KEY));
  // An invalid previous boundary cannot be replaced with a provable maximum.
  if (previous !== null && maxDeletedSeq > previous) {
    await tx.put(STORE_NAMES.META, maxDeletedSeq, PRUNED_THROUGH_KEY);
  }
  return deletedCount;
};
