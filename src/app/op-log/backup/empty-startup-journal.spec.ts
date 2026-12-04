import { OperationLogStoreService } from '../persistence/operation-log-store.service';
import {
  assertEmptyStartupJournal,
  StartupRestoreNotEmptyError,
} from './empty-startup-journal';

describe('assertEmptyStartupJournal', () => {
  it('refuses an existing cache with the typed startup error', async () => {
    const store = jasmine.createSpyObj<OperationLogStoreService>(
      'OperationLogStoreService',
      ['loadStateCache', 'getOpsAfterSeq'],
    );
    store.loadStateCache.and.resolveTo({} as never);
    store.getOpsAfterSeq.and.resolveTo([]);

    await expectAsync(assertEmptyStartupJournal(store)).toBeRejectedWithError(
      StartupRestoreNotEmptyError,
    );
  });

  it('admits an empty journal', async () => {
    const store = jasmine.createSpyObj<OperationLogStoreService>(
      'OperationLogStoreService',
      ['loadStateCache', 'getOpsAfterSeq'],
    );
    store.loadStateCache.and.resolveTo(null);
    store.getOpsAfterSeq.and.resolveTo([]);

    await expectAsync(assertEmptyStartupJournal(store)).toBeResolved();
  });
});
