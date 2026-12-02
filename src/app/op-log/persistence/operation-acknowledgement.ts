import { inject } from '@angular/core';
import { ReceiptStore } from '../../plugins/save-confirmation/receipt-store';
import type { Operation } from '../core/operation.types';
import { acknowledgeOperations } from './acknowledge-operations.util';
import { OPS_INDEXES, STORE_NAMES } from './db-keys.const';
import type { OpLogDbAdapter } from './op-log-db-adapter';
import type { StoredOperationLogEntry } from './operation-log-store-rows';
import {
  readRowWeeklyExactUpload,
  type WeeklyExactUpload,
  type WeeklyUploadAcknowledgements,
} from './weekly-exact-upload';

type AcknowledgementArgs = [
  seqs: number[],
  originals?: ReadonlyMap<string, Operation>,
  weeklyUploads?: WeeklyUploadAcknowledgements,
];

interface AcknowledgementPort {
  markSynced(...args: AcknowledgementArgs): Promise<void>;
  readWeeklyExactUpload(opId: string): Promise<WeeklyExactUpload | undefined>;
}

export const createAcknowledgementPort = (
  adapter: OpLogDbAdapter,
  ensureInit: () => Promise<void>,
  invalidateUnsyncedCache: () => void,
): AcknowledgementPort => {
  const receipts = inject(ReceiptStore);
  return {
    markSynced: (
      ...[seqs, originals, weeklyUploads]: AcknowledgementArgs
    ): Promise<void> =>
      receipts.recordAcknowledgement(async (collect) => {
        await ensureInit();
        await adapter.transaction([STORE_NAMES.OPS], 'readwrite', (tx) =>
          acknowledgeOperations(tx, seqs, originals, collect, weeklyUploads),
        );
        invalidateUnsyncedCache();
      }),
    readWeeklyExactUpload: async (
      opId: string,
    ): Promise<WeeklyExactUpload | undefined> => {
      await ensureInit();
      const row = await adapter.getFromIndex<StoredOperationLogEntry>(
        STORE_NAMES.OPS,
        OPS_INDEXES.BY_ID,
        opId,
      );
      return readRowWeeklyExactUpload(row);
    },
  };
};
