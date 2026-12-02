import {
  DOWNLOAD_PAGE_SIZE,
  MAX_DOWNLOAD_ITERATIONS,
} from '../op-log/core/operation-log.const';
import { isFullStateOpType, OpType } from '../op-log/core/operation.types';
import type {
  OperationSyncCapable,
  SyncOperation,
} from '../op-log/sync-providers/provider.interface';

const KNOWN_OPERATION_TYPES = new Set<string>(Object.values(OpType));

/** Stock full-state metadata supplies no independent proof of retained history. */
export const readContiguousKrOps = async (
  provider: OperationSyncCapable,
  isCurrent: () => boolean,
  verify: (ops: SyncOperation[]) => Promise<boolean>,
): Promise<number | undefined> => {
  const seen = new Set<string>();
  let cursor = 0;
  let head: number | undefined;
  for (let page = 0; page < MAX_DOWNLOAD_ITERATIONS && isCurrent(); page++) {
    const result = await provider.downloadOps(cursor, undefined, DOWNLOAD_PAGE_SIZE);
    head ??= result.latestSeq;
    if (
      !isCurrent() ||
      !Number.isSafeInteger(head) ||
      head <= 0 ||
      result.latestSeq !== head ||
      result.gapDetected ||
      result.snapshotVectorClock !== undefined ||
      !result.ops.length ||
      result.ops.length > DOWNLOAD_PAGE_SIZE
    ) {
      return undefined;
    }
    const ops: SyncOperation[] = [];
    for (const { op, serverSeq } of result.ops) {
      if (
        serverSeq !== ++cursor ||
        cursor > head ||
        seen.has(op.id) ||
        !KNOWN_OPERATION_TYPES.has(op.opType) ||
        isFullStateOpType(op.opType)
      ) {
        return undefined;
      }
      seen.add(op.id);
      ops.push(op);
    }
    const expectsMore = cursor < head;
    if (result.hasMore !== expectsMore || !(await verify(ops)) || !isCurrent()) {
      return undefined;
    }
    if (cursor === head) return head;
  }
  return undefined;
};
