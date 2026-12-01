import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import type { ArchiveModel } from '../../../features/archive/archive.model';
import { remoteArchiveDataApplied } from '../../../features/archive/store/archive.actions';
import { TASK_FEATURE_NAME } from '../../../features/tasks/store/task.reducer';
import {
  createBaseState,
  createMockTask,
} from '../../../root-store/meta/task-shared-meta-reducers/test-utils';
import type { Operation } from '../../core/operation.types';
import { STORE_NAMES } from '../../persistence/db-keys.const';
import { OperationLogHydratorService } from '../../persistence/operation-log-hydrator.service';
import { OperationLogStoreService } from '../../persistence/operation-log-store.service';
import { CURRENT_SCHEMA_VERSION } from '../../persistence/schema-migration.service';
import type { RestoreEvidence } from '../../persistence/weekly-restore-evidence';
import {
  archive,
  childId,
  parentId,
  type ArchivePart,
  useRestoreReplayFixture,
} from './weekly-restore-replay.fixture.spec';

const checkpointKey = (op: Operation): string => `weekly_restore:${op.id}`;
const unrelatedKey = 'test:unrelated-meta';
const unrelatedValue = { marker: 'retained across restore and replacement' };

const gate = (): { wait: Promise<void>; release: () => void } => {
  let release = (): void => {
    throw new Error('Test gate has no resolver');
  };
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
};

describe('durable weekly restore checkpoint', () => {
  const fixture = useRestoreReplayFixture();
  const {
    hooks,
    withDatabase,
    readDurableRestore,
    receive,
    seedAcceptedRestore,
    stopAtCheckpoint,
  } = fixture;
  const getLog = (): OperationLogStoreService => TestBed.inject(OperationLogStoreService);
  const retryRestore = (): Promise<void> =>
    TestBed.inject(OperationLogHydratorService).retryFailedRemoteOps();

  const readEvidence = async (op: Operation): Promise<RestoreEvidence> => {
    const evidence = await withDatabase((db) =>
      db.get(STORE_NAMES.META, checkpointKey(op)),
    );
    if (!evidence) throw new Error('The real apply did not save its restore checkpoint');
    return evidence as RestoreEvidence;
  };

  const observeArchiveOnlyRetry = () => {
    const dispatch = fixture.observeDispatch(fixture.store);
    return (): void => {
      expect(
        dispatch.calls
          .allArgs()
          .filter(([action]) => action.type !== remoteArchiveDataApplied.type),
      ).toEqual([]);
    };
  };

  const expectApplied = async (op: Operation, seq: number): Promise<void> => {
    const { entry } = await readDurableRestore(op.id);
    expect(entry?.op).toEqual(op);
    expect(entry?.seq).toBe(seq);
    expect(entry?.applicationStatus).toBe('applied');
    expect(await getLog().getFailedRemoteOps()).toEqual([]);
  };

  const expectUnrelatedMeta = async (): Promise<void> => {
    expect(await withDatabase((db) => db.get(STORE_NAMES.META, unrelatedKey))).toEqual(
      unrelatedValue,
    );
  };

  it('completes both archive parts from a fully saved reducer checkpoint', async () => {
    const { operation } = await seedAcceptedRestore();
    const seq = await stopAtCheckpoint(operation);
    const evidence = await readEvidence(operation);
    expect(evidence.seq).toBe(seq);
    expect(evidence.application.rootId).toBe(parentId);
    expect(Object.keys(evidence.application.byId)).toEqual(
      jasmine.arrayWithExactContents([parentId, childId]),
    );
    expect(Object.keys(evidence.application.archiveInputs)).toEqual(
      jasmine.arrayWithExactContents([parentId, childId]),
    );
    expect(evidence.completed).toEqual({ young: false, old: false });
    const writes: ArchivePart[] = [];
    hooks.beforeWrite = (parts) => {
      writes.push(...parts);
    };
    const expectNoActiveDispatch = observeArchiveOnlyRetry();

    await retryRestore();

    expectNoActiveDispatch();
    fixture.expectRestoredTree((await firstValueFrom(fixture.store))[TASK_FEATURE_NAME]);
    await fixture.expectEmptyArchives();
    await expectApplied(operation, seq);
    expect(writes).toEqual([STORE_NAMES.ARCHIVE_YOUNG, STORE_NAMES.ARCHIVE_OLD]);
    expect((await readEvidence(operation)).completed).toEqual({ young: true, old: true });
  });

  it('preserves both archives when the saved reducer result is missing a participant', async () => {
    const { operation } = await seedAcceptedRestore();
    const seq = await stopAtCheckpoint(operation);
    const before = await readDurableRestore(operation.id);
    const evidence = await readEvidence(operation);
    const { byId, archiveInputs } = evidence.application;
    expect(byId[childId].status).toBe('applied');
    expect(archiveInputs[childId].old.listed).toBeTrue();

    // Model an incomplete internal save on this empty-profile fixture. The rest
    // of the record, including the operation binding, came from normal apply.
    evidence.application = {
      ...evidence.application,
      byId: { [parentId]: byId[parentId] },
      archiveInputs: { [parentId]: archiveInputs[parentId] },
    };
    await withDatabase((db) =>
      db.put(STORE_NAMES.META, evidence, checkpointKey(operation)),
    );
    const expectNoActiveDispatch = observeArchiveOnlyRetry();

    await retryRestore();

    const after = await readDurableRestore(operation.id);
    expectNoActiveDispatch();
    expect(after.entry?.op).toEqual(operation);
    expect(after.entry?.seq).toBe(seq);
    expect((await getLog().getFailedRemoteOps()).map(({ op }) => op.id)).toEqual([
      operation.id,
    ]);
    expect(after.young)
      .withContext('root removal must not commit from incomplete evidence')
      .toEqual(before.young);
    expect(after.old).toEqual(before.old);
    expect((await readEvidence(operation)).completed).toEqual({
      young: false,
      old: false,
    });
  });

  it('does not commit an archive part when its operation row disappears after preflight', async () => {
    const { operation } = await seedAcceptedRestore();
    const seq = await stopAtCheckpoint(operation);
    const before = await readDurableRestore(operation.id);
    const evidence = await readEvidence(operation);
    let loss: Promise<void> | undefined;
    hooks.beforeWrite = (parts, db) => {
      if (!parts.includes(STORE_NAMES.ARCHIVE_YOUNG) || loss) return;
      // Queue the loss ahead of the part transaction. META serializes them on
      // both the existing path and a part transaction that also includes OPS.
      const tx = db.transaction([STORE_NAMES.OPS, STORE_NAMES.META], 'readwrite');
      loss = new Promise<void>((resolve, reject) => {
        tx.addEventListener(
          'complete',
          () => {
            resolve();
          },
          { once: true },
        );
        tx.addEventListener(
          'abort',
          () => {
            reject(tx.error ?? new Error('test row-loss transaction aborted'));
          },
          { once: true },
        );
      });
      tx.objectStore(STORE_NAMES.OPS).delete(seq);
    };
    const expectNoActiveDispatch = observeArchiveOnlyRetry();

    await retryRestore();
    if (!loss) throw new Error('Retry did not reach the first archive part');
    await loss;

    const after = await readDurableRestore(operation.id);
    expectNoActiveDispatch();
    expect(after.entry).withContext('the operation row is absent').toBeUndefined();
    expect(after.young)
      .withContext('young archive put must not commit after row loss')
      .toEqual(before.young);
    expect(after.old).toEqual(before.old);
    expect(await readEvidence(operation)).toEqual(evidence);
  });

  it('treats a waiting retry of an already finalized restore as an idempotent success', async () => {
    const { operation } = await seedAcceptedRestore();
    const seq = await stopAtCheckpoint(operation);
    const firstHasArchiveResult = gate();
    const waitingRetryHasReadPending = gate();
    const finalizeFirst = gate();
    const runWaitingRetry = gate();
    const apply = fixture.applier.applyOperations.bind(fixture.applier);
    let attempts = 0;
    const retryApply = spyOn(fixture.applier, 'applyOperations').and.callFake(
      async (ops, options) => {
        attempts += 1;
        if (attempts === 1) {
          const result = await apply(ops, options);
          firstHasArchiveResult.release();
          await finalizeFirst.wait;
          return result;
        }
        waitingRetryHasReadPending.release();
        await runWaitingRetry.wait;
        return apply(ops, options);
      },
    );
    const writes: ArchivePart[] = [];
    hooks.beforeWrite = (parts) => {
      writes.push(...parts);
    };
    const expectNoActiveDispatch = observeArchiveOnlyRetry();

    const first = retryRestore();
    await firstHasArchiveResult.wait;
    const waiting = retryRestore();
    try {
      await waitingRetryHasReadPending.wait;
      finalizeFirst.release();
      await first;
      await expectApplied(operation, seq);
      const committed = await readDurableRestore(operation.id);
      expect(writes).toEqual([STORE_NAMES.ARCHIVE_YOUNG, STORE_NAMES.ARCHIVE_OLD]);
      writes.length = 0;
      runWaitingRetry.release();
      await waiting;
      const result = await retryApply.calls.mostRecent().returnValue;
      expect(result.appliedOps.map(({ id }) => id)).toEqual([operation.id]);
      expect(result.failedOp?.op.id).toBeUndefined();
      expect(writes).toEqual([]);
      const after = await readDurableRestore(operation.id);
      expect(after.young).toEqual(committed.young);
      expect(after.old).toEqual(committed.old);
      await expectApplied(operation, seq);
      expectNoActiveDispatch();
    } finally {
      finalizeFirst.release();
      runWaitingRetry.release();
      await Promise.all([first, waiting]);
    }
  });

  for (const failureFinishesFirst of [true, false]) {
    it(`converges when the ${failureFinishesFirst ? 'failed' : 'successful'} retry finalizes first`, async () => {
      const { operation } = await seedAcceptedRestore();
      const seq = await stopAtCheckpoint(operation);
      const archiveResults = [gate(), gate()];
      const finalize = [gate(), gate()];
      const apply = fixture.applier.applyOperations.bind(fixture.applier);
      let attempt = 0;
      hooks.beforeWrite = () => {
        delete hooks.beforeWrite;
        throw new DOMException('test archive storage failure', 'AbortError');
      };
      spyOn(fixture.applier, 'applyOperations').and.callFake(async (ops, options) => {
        const index = attempt++;
        const result = await apply(ops, options);
        expect(result.failedOp?.op.id).toBe(index === 0 ? operation.id : undefined);
        archiveResults[index].release();
        await finalize[index].wait;
        return result;
      });
      const expectNoActiveDispatch = observeArchiveOnlyRetry();

      const failing = retryRestore();
      await archiveResults[0].wait;
      const succeeding = retryRestore();
      try {
        await archiveResults[1].wait;
        if (failureFinishesFirst) {
          finalize[0].release();
          await failing;
        } else {
          finalize[1].release();
          await succeeding;
          await expectApplied(operation, seq);
        }
      } finally {
        finalize.forEach(({ release }) => {
          release();
        });
        await Promise.all([failing, succeeding]);
      }

      expectNoActiveDispatch();
      await fixture.expectEmptyArchives();
      await expectApplied(operation, seq);
    });
  }

  it('removes the proven root copy while retaining both ambiguous child copies', async () => {
    const { operation, old } = await seedAcceptedRestore();
    const changedChild = { ...fixture.child, title: 'distinct old copy' };
    const changedOld = archive(changedChild);
    expect(changedOld).not.toEqual(old);
    await fixture.archiveDb.saveArchiveOld(changedOld);

    await receive(operation);

    const { entry, young, old: oldAfter } = await readDurableRestore(operation.id);
    const evidence = await readEvidence(operation);
    expect(evidence.application.byId[parentId].status).toBe('applied');
    expect(evidence.application.byId[childId].status).toBe('unresolved');
    const active = (await firstValueFrom(fixture.store))[TASK_FEATURE_NAME];
    expect(active.ids).toEqual([parentId]);
    expect(active.entities[parentId]?.subTaskIds).toEqual([]);
    expect(entry?.op).toEqual(operation);
    expect((await getLog().getFailedRemoteOps()).map(({ op }) => op.id)).toEqual([
      operation.id,
    ]);
    expect(oldAfter?.data).toEqual(changedOld);
    expect(young?.data.task.entities[childId]).toEqual(fixture.child);
    expect(young?.data)
      .withContext('a settled root must be removed even when the child stays')
      .toEqual(archive(fixture.child));
  });

  const replaceArchives = (young: ArchiveModel, old: ArchiveModel): Promise<void> =>
    getLog().runRemoteStateReplacement({
      baselineState: createBaseState(),
      vectorClock: {},
      schemaVersion: CURRENT_SCHEMA_VERSION,
      snapshotEntityKeys: [],
      archiveYoung: young,
      archiveOld: old,
    });

  const completedPriorScope = async (): Promise<{
    operation: Operation;
    priorSeq: number;
    newYoung: ArchiveModel;
    newOld: ArchiveModel;
    extra: ReturnType<typeof createMockTask>;
  }> => {
    const { operation, young, old } = await seedAcceptedRestore();
    await receive(operation);
    const evidence = await readEvidence(operation);
    if (evidence.seq === null) throw new Error('Missing checkpoint for the prior scope');
    await expectApplied(operation, evidence.seq);
    expect(evidence.completed).toEqual({ young: true, old: true });
    await withDatabase((db) => db.put(STORE_NAMES.META, unrelatedValue, unrelatedKey));

    const extra = createMockTask({ id: 'replacement-only-task', isDone: true });
    const newYoung = structuredClone(young);
    newYoung.task.ids.push(extra.id);
    newYoung.task.entities[extra.id] = extra;
    return { operation, priorSeq: evidence.seq, newYoung, newOld: old, extra };
  };

  for (const path of ['checkpoint', 'direct'] as const) {
    it(`uses the replacement archives for a fresh ${path} restore of the same operation`, async () => {
      const { operation, priorSeq, newYoung, newOld, extra } =
        await completedPriorScope();

      await replaceArchives(newYoung, newOld);
      const replaced = await readDurableRestore(operation.id);
      expect(replaced.entry).toBeUndefined();
      expect(replaced.young?.data).toEqual(newYoung);
      expect(replaced.old?.data).toEqual(newOld);
      await expectUnrelatedMeta();
      fixture.endSession();
      fixture.startSession(createBaseState());

      if (path === 'checkpoint') {
        await receive(operation);
        const fresh = await readDurableRestore(operation.id);
        expect(fresh.entry?.op).toEqual(operation);
        expect(fresh.entry?.seq).not.toBe(priorSeq);
        expect(fresh.entry?.applicationStatus).toBe('applied');
      } else {
        const active = await fixture.replayRestore(operation);
        fixture.expectRestoredTree(active);
      }

      const after = await readDurableRestore(operation.id);
      if (path === 'direct') expect(after.entry).toBeUndefined();
      expect(after.young?.data).toEqual(archive(extra));
      expect(after.old?.data).toEqual(archive());
      await expectUnrelatedMeta();
    });
  }

  it('rolls back the replacement of OPS, both archives and the prior metadata together', async () => {
    const { operation, newYoung, newOld } = await completedPriorScope();
    const before = await readDurableRestore(operation.id);
    const evidence = await readEvidence(operation);
    let reachedOldPut = false;
    hooks.afterOpen = (parts, tx) => {
      if (parts.length !== 2) return;
      const objectStore = tx.objectStore.bind(tx);
      spyOn(tx, 'objectStore').and.callFake((name) => {
        const store = objectStore(name);
        if (name === STORE_NAMES.ARCHIVE_OLD) {
          const put = store.put.bind(store);
          spyOn(store, 'put').and.callFake((value: unknown, key?: IDBValidKey) => {
            const request = put(value, key);
            request.addEventListener(
              'success',
              () => {
                reachedOldPut = true;
                tx.abort();
              },
              { once: true },
            );
            return request;
          });
        }
        return store;
      });
    };

    await expectAsync(replaceArchives(newYoung, newOld)).toBeRejected();

    expect(reachedOldPut)
      .withContext('native abort after the replacement writes were queued')
      .toBeTrue();
    expect(await readDurableRestore(operation.id)).toEqual(before);
    expect(await readEvidence(operation)).toEqual(evidence);
    await expectUnrelatedMeta();
  });
});
