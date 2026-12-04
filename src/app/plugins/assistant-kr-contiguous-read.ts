import { CURRENT_SCHEMA_VERSION } from '@sp/shared-schema';
import {
  DOWNLOAD_PAGE_SIZE,
  MAX_DOWNLOAD_ITERATIONS,
} from '../op-log/core/operation-log.const';
import { ActionType, isFullStateOpType, OpType } from '../op-log/core/operation.types';
import type {
  OperationSyncCapable,
  ServerSyncOperation,
  SyncOperation,
} from '../op-log/sync-providers/provider.interface';

const KNOWN_OPERATION_TYPES = new Set<string>(Object.values(OpType));
const LOAD_ALL_DATA_ACTION: string = ActionType.LOAD_ALL_DATA;

export const isKrInitialImport = (op: SyncOperation): boolean =>
  op.opType === 'SYNC_IMPORT' &&
  op.actionType === LOAD_ALL_DATA_ACTION &&
  op.entityType === 'ALL' &&
  op.entityId === undefined &&
  op.entityIds === undefined &&
  op.repairBaseServerSeq === undefined &&
  op.schemaVersion === CURRENT_SCHEMA_VERSION &&
  (op.syncImportReason === undefined || op.syncImportReason === 'SERVER_MIGRATION') &&
  op.isPayloadEncrypted === true &&
  typeof op.payload === 'string';

export type KrWireRow = Pick<ServerSyncOperation, 'serverSeq' | 'op'>;
type Download = Pick<OperationSyncCapable, 'downloadOps'>;

/** Snapshot metadata may accompany position 1. Keep the original operation at its position. */
export const readPositionedKrOps = async (
  provider: Download,
  isCurrent: () => boolean,
  verify: (ops: KrWireRow[]) => Promise<boolean>,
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
      !result.ops.length ||
      result.ops.length > DOWNLOAD_PAGE_SIZE
    ) {
      return undefined;
    }
    const first = result.ops[0];
    const startsWithImport =
      cursor === 0 && first.serverSeq === 1 && isKrInitialImport(first.op);
    if (result.snapshotVectorClock !== undefined && !startsWithImport) return undefined;
    const ops: KrWireRow[] = [];
    for (const { op, serverSeq } of result.ops) {
      if (
        serverSeq !== ++cursor ||
        cursor > head ||
        seen.has(op.id) ||
        !KNOWN_OPERATION_TYPES.has(op.opType) ||
        ((isFullStateOpType(op.opType) || op.actionType === LOAD_ALL_DATA_ACTION) &&
          !(cursor === 1 && startsWithImport))
      ) {
        return undefined;
      }
      seen.add(op.id);
      ops.push({ op, serverSeq });
    }
    const expectsMore = cursor < head;
    if (result.hasMore !== expectsMore || !(await verify(ops)) || !isCurrent()) {
      return undefined;
    }
    if (cursor === head) return head;
  }
  return undefined;
};

export const readContiguousKrOps = (
  provider: Download,
  isCurrent: () => boolean,
  verify: (ops: SyncOperation[]) => Promise<boolean>,
): Promise<number | undefined> =>
  readPositionedKrOps(provider, isCurrent, (page) => verify(page.map(({ op }) => op)));
