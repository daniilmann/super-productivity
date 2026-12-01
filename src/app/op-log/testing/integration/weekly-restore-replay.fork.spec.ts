import { TestBed } from '@angular/core/testing';
import { applyRemoteOperations } from '@sp/sync-core';
import { firstValueFrom } from 'rxjs';
import { remoteArchiveDataApplied } from '../../../features/archive/store/archive.actions';
import { TaskArchiveService } from '../../../features/archive/task-archive.service';
import { TASK_FEATURE_NAME } from '../../../features/tasks/store/task.reducer';
import { STORE_NAMES } from '../../persistence/db-keys.const';
import { OperationLogHydratorService } from '../../persistence/operation-log-hydrator.service';
import { OperationLogStoreService } from '../../persistence/operation-log-store.service';
import {
  archive,
  type ArchivePart,
  useRestoreReplayFixture,
} from './weekly-restore-replay.fixture.spec';

describe('restore replay across both archives', () => {
  const fixture = useRestoreReplayFixture();
  const {
    child,
    endSession,
    expectEmptyArchives,
    expectRestoredTree,
    observeDispatch,
    parent,
    readDurableRestore,
    replayRestore,
    restoreOperation,
    seedAcceptedRestore,
    startSession,
  } = fixture;

  it('removes both copies of a child when replaying an accepted weekly restore', async () => {
    const { operation } = await seedAcceptedRestore();
    const active = await replayRestore(operation);
    expectRestoredTree(active);
    await expectEmptyArchives();
  });

  it('removes an ordinary restore tree split across the two archives', async () => {
    await fixture.archiveDb.saveArchiveYoung(archive(parent));
    await fixture.archiveDb.saveArchiveOld(archive(child));

    const active = await replayRestore(
      restoreOperation({ task: parent, subTasks: [child] }),
    );

    expectRestoredTree(active);
    await expectEmptyArchives();
  });

  const scenarios = [
    { name: 'before the first archive write', committedYoung: false },
    { name: 'after the young commit and before the old write', committedYoung: true },
  ];

  for (const { name, committedYoung } of scenarios) {
    it(`resumes an archive-pending weekly restore in a fresh store ${name}`, async () => {
      const { operation, young, old } = await seedAcceptedRestore();
      const log = TestBed.inject(OperationLogStoreService);
      await log.init();
      const before = await readDurableRestore(operation.id);
      const crash = new Error('test interruption before remote apply finalization');
      const writes: ArchivePart[] = [];
      let interruptOldWrite = committedYoung;
      let reachedOldWrite = false;
      fixture.hooks.beforeWrite = (parts) => {
        if (interruptOldWrite && parts.includes(STORE_NAMES.ARCHIVE_OLD)) {
          reachedOldWrite = true;
          throw crash;
        }
        writes.push(...parts);
      };

      const originalDispatch = observeDispatch(fixture.store);
      const receive = applyRemoteOperations({
        ops: [operation],
        store: log,
        applier: {
          applyOperations: async (ops, options) => {
            const result = await fixture.applier.applyOperations(ops, {
              skipDeferredLocalActions: true,
              onReducersCommitted: async (committed, failures) => {
                await options.onReducersCommitted(committed, failures);
                if (!committedYoung) throw crash;
              },
            });
            // Model a lost process before the caller can record the archive error.
            if (reachedOldWrite && result.failedOp?.op.id === operation.id) throw crash;
            return result;
          },
        },
      });
      await expectAsync(receive).toBeRejectedWith(crash);
      expect(reachedOldWrite).toBe(committedYoung);

      const stopped = await readDurableRestore(operation.id);
      expect(before.entry).toBeUndefined();
      expect(stopped.entry?.op).toEqual(operation);
      expect(stopped.entry?.applicationStatus).toBe('archive_pending');
      expect(stopped.entry?.reducerRejectedAt).toBeUndefined();
      // The sync completion gate still sees this exact op as outstanding.
      expect((await log.getFailedRemoteOps()).map(({ op }) => op.id)).toEqual([
        operation.id,
      ]);
      expect(originalDispatch).not.toHaveBeenCalledWith(remoteArchiveDataApplied());
      expect(writes).toEqual(committedYoung ? [STORE_NAMES.ARCHIVE_YOUNG] : []);
      expect(stopped.young?.data).toEqual(committedYoung ? archive() : young);
      expect(before.old?.data).toEqual(old);
      expect(stopped.old).toEqual(before.old);

      // Give the new Store the already committed active state. Snapshot selection
      // and hydration replay are separate from this archive-only retry probe.
      const activeAtCheckpoint = structuredClone(await firstValueFrom(fixture.store));
      expectRestoredTree(activeAtCheckpoint[TASK_FEATURE_NAME]);
      const originalStore = fixture.store;
      const originalApplier = fixture.applier;
      endSession();
      startSession(activeAtCheckpoint);
      expect(fixture.store).not.toBe(originalStore);
      expect(fixture.applier).not.toBe(originalApplier);

      interruptOldWrite = false;
      writes.length = 0;
      const dispatch = observeDispatch(fixture.store);
      const readProjection = spyOn(
        TestBed.inject(TaskArchiveService),
        'readRestoreArchives',
      ).and.callThrough();
      const retry = spyOn(fixture.applier, 'applyOperations').and.callThrough();
      await TestBed.inject(OperationLogHydratorService).retryFailedRemoteOps();

      expect(retry).toHaveBeenCalledOnceWith([operation], {
        skipReducerDispatch: true,
        skipDeferredLocalActions: true,
      });
      expect(
        dispatch.calls
          .allArgs()
          .filter(([action]) => action.type !== remoteArchiveDataApplied.type),
      ).toEqual([]);
      expect(readProjection)
        .withContext('no new projection for restore planning or classification')
        .not.toHaveBeenCalled();
      expect((await firstValueFrom(fixture.store))[TASK_FEATURE_NAME]).toEqual(
        activeAtCheckpoint[TASK_FEATURE_NAME],
      );

      const result = retry.calls.any()
        ? await retry.calls.mostRecent().returnValue
        : undefined;
      const finished = await readDurableRestore(operation.id);
      const reason = result?.failedOp?.error.name ?? 'none';
      const detail = `retry error=${reason}; new checkpoint meta keys=${JSON.stringify(
        stopped.metaKeys.filter((key) => !before.metaKeys.includes(key)),
      )}`;
      expect(finished.entry?.op).toEqual(operation);
      expect(finished.entry?.seq).toBe(stopped.entry?.seq);
      expect(finished.entry?.applicationStatus).withContext(detail).toBe('applied');
      expect(finished.young?.data).toEqual(archive());
      expect(finished.old?.data).withContext(detail).toEqual(archive());
      expect(writes).toEqual(
        committedYoung
          ? [STORE_NAMES.ARCHIVE_OLD]
          : [STORE_NAMES.ARCHIVE_YOUNG, STORE_NAMES.ARCHIVE_OLD],
      );
    });
  }
});
