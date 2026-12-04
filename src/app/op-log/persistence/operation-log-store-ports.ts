import { createAcknowledgementPort } from './operation-acknowledgement';
import { AssistantJournal, invalidateAssistantJournal } from './assistant-journal';
import type { OpLogDbAdapter, OpLogTx } from './op-log-db-adapter';
import type { TabSeqFrontierService } from './tab-seq-frontier.service';
import { deletePrunedOps, prunedThroughReader } from './weekly-ops-freshness';
import {
  clearOperationsAndRestoreEvidence,
  pendingRows,
} from './weekly-restore-evidence';

type StorePorts = Readonly<
  ReturnType<typeof createAcknowledgementPort> & {
    getPrunedThrough: ReturnType<typeof prunedThroughReader>;
    getFailedRemoteOps: ReturnType<typeof pendingRows>;
    prune: typeof deletePrunedOps;
    assistantJournal: () => Promise<AssistantJournal>;
  }
>;

export const createStorePorts = (
  { adapter, frontier }: { adapter: OpLogDbAdapter; frontier: TabSeqFrontierService },
  ensureInit: () => Promise<void>,
  invalidateUnsyncedCache: () => void,
): StorePorts => ({
  ...createAcknowledgementPort(adapter, ensureInit, invalidateUnsyncedCache),
  getPrunedThrough: prunedThroughReader(adapter, ensureInit),
  getFailedRemoteOps: pendingRows(adapter, ensureInit),
  prune: deletePrunedOps,
  assistantJournal: async (): Promise<AssistantJournal> => {
    await ensureInit();
    return new AssistantJournal(adapter, frontier);
  },
});

/** Invalidate evidence about the removed history in the caller's OPS+META transaction. */
export const clearOperationHistory = async (tx: OpLogTx): Promise<void> => {
  await clearOperationsAndRestoreEvidence(tx);
  await invalidateAssistantJournal(tx);
};
