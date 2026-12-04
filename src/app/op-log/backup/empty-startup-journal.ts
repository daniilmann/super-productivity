import { OperationLogStoreService } from '../persistence/operation-log-store.service';
import { isExampleTaskCreateOp } from '../validation/is-example-task-op.util';

export class StartupRestoreNotEmptyError extends Error {
  constructor() {
    super('Legacy startup import refused: this profile already contains data.');
    this.name = 'StartupRestoreNotEmptyError';
  }
}

// Called only after flushing writes, with the operation log lock held.
export const assertEmptyStartupJournal = async (
  store: OperationLogStoreService,
): Promise<void> => {
  const cache = await store.loadStateCache();
  const entries = await store.getOpsAfterSeq(0);
  if (
    cache !== null ||
    entries.some(
      (entry) =>
        entry.source !== 'local' ||
        entry.syncedAt != null ||
        entry.rejectedAt != null ||
        !isExampleTaskCreateOp(entry),
    )
  ) {
    throw new StartupRestoreNotEmptyError();
  }
};
