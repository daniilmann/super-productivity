import { TestBed } from '@angular/core/testing';
import type { AcceptedRef } from '@super-productivity/plugin-api';
import { addSubTask } from '../features/tasks/store/task.actions';
import { OperationApplierService } from '../op-log/apply/operation-applier.service';
import {
  OpType,
  extractActionPayload,
  type OperationLogEntry,
} from '../op-log/core/operation.types';
import type { DownloadOutcome } from '../op-log/core/types/sync-results.types';
import { OperationLogSyncService } from '../op-log/sync/operation-log-sync.service';
import { OperationWriteFlushService } from '../op-log/sync/operation-write-flush.service';
import { SyncSessionValidationService } from '../op-log/sync/sync-session-validation.service';
import type { FuzzDevice } from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { getOpEntityIds } from '../op-log/util/get-op-entity-ids.util';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';
import {
  active,
  childId,
  expectArchived,
  expectSaved,
  expectTree,
  log,
  originalRestore,
  participantIds,
  restore,
  rootId,
  task,
  useArchiveRestoreHarness,
} from './weekly-archive-cold-restore.fixture.spec';
import {
  archiveAction,
  captured,
  destinationId,
  expectRemoteApplied,
  flushAction,
  link,
  movedTree,
  observeArchiveWrites,
  originalTree,
  projectId,
  reparentAction,
  restoreAction,
  tree,
  withReductionObserver,
  type Reduction,
} from './weekly-archive-reparent.fixture.spec';
import { withWeeklyDocument } from './weekly-archive-reopen-document.fixture.spec';

describe('ordinary reparent during restore of the former archive tree', () => {
  let reductions: Map<FuzzDevice, Reduction[]>;
  const fixture = useArchiveRestoreHarness(() => {
    reductions = new Map();
    return withReductionObserver((step) => {
      const current = fixture.harness.current;
      if (!current) return;
      const steps = reductions.get(current) ?? [];
      steps.push(step);
      reductions.set(current, steps);
    });
  });

  const sync = async (device: FuzzDevice): Promise<void> => {
    expect(await fixture.harness.sync(device))
      .withContext(device.name)
      .toBeTrue();
  };

  const setup = async (): Promise<FuzzDevice> => {
    const { author, harness } = fixture;
    const mover = await fixture.start('ReparentMover');
    await harness.as(author, async () => {
      await fixture.createClosedTree();
      await fixture.addRoot(task(destinationId));
      await harness.dispatch(
        TaskSharedActions.updateTask({ task: { id: childId, changes: { notes: link } } }),
      );
    });
    await sync(author);
    await sync(mover);
    return mover;
  };

  const moveChild = (): Promise<OperationLogEntry> =>
    withWeeklyDocument(async (api) => {
      const before = await log().getLastSeq();
      const operations = [
        { type: 'update', taskId: childId, updates: { parentId: destinationId } },
      ] as const;
      expect(
        await api.batchUpdateForProject({ projectId, operations: [...operations] }),
      ).toEqual({ success: true, createdTaskIds: {} });
      await TestBed.inject(OperationWriteFlushService).flushPendingWrites();
      const entry = await captured(before, reparentAction);
      expect(entry.op).toEqual(
        jasmine.objectContaining({ entityType: 'PROJECT', opType: OpType.Batch }),
      );
      expect(getOpEntityIds(entry.op)).toEqual([projectId]);
      const payload = extractActionPayload(entry.op.payload);
      expect(payload['operations']).toEqual([...operations]);
      expect(payload['weeklyOutcome']).toBeUndefined();
      return entry;
    });

  const reopen = async (): Promise<AcceptedRef> => {
    const before = await log().getLastSeq();
    const accepted = await restore();
    const entry = await originalRestore(before);
    expect(entry.op.id).toBe(accepted.ref.opId);
    return accepted;
  };

  const archiveAndRestore = async (): Promise<{
    archived: OperationLogEntry;
    accepted: AcceptedRef;
  }> => {
    const before = await log().getLastSeq();
    await fixture.archiveTree();
    const archived = await captured(before, archiveAction);
    expect(archived.op.entityType).toBe('TASK');
    expect(getOpEntityIds(archived.op)).toEqual(
      jasmine.arrayWithExactContents(participantIds),
    );
    await expectArchived(participantIds, [], 'A after native archive');
    const accepted = await reopen();
    await expectTree('A after accepting the original full restore');
    return { archived, accepted };
  };

  const download = (device: FuzzDevice): Promise<DownloadOutcome> =>
    fixture.harness.as(device, () =>
      TestBed.inject(SyncSessionValidationService).withSession(() =>
        TestBed.inject(OperationLogSyncService).downloadRemoteOps(device.client, {
          isNeverSynced: false,
          keepDecryptedPrefix: true,
        }),
      ),
    );

  const expectMovedTree = async (phase: string): Promise<void> => {
    expect(tree(active())).withContext(phase).toEqual(movedTree);
    await withWeeklyDocument(async (api) => {
      const tasks = await api.getTasks();
      expect(tasks.filter(({ id }) => id === childId))
        .withContext(phase)
        .toEqual([
          jasmine.objectContaining({
            id: childId,
            projectId,
            parentId: destinationId,
            notes: link,
          }),
        ]);
    });
  };

  const expectArchivePrefixResult = async (
    device: FuzzDevice,
    delivery: object,
  ): Promise<void> => {
    const steps = (reductions.get(device) ?? []).filter(
      ({ action }) => action !== reparentAction,
    );
    expect(steps.map(({ action }) => action)).toEqual([
      flushAction,
      archiveAction,
      restoreAction,
    ]);
    expect(steps[0]?.before).toEqual(movedTree);
    const firstDivergence = steps.find(
      ({ after }) =>
        after.childParent !== destinationId ||
        after.parentIds.length !== 1 ||
        after.parentIds[0] !== destinationId,
    );
    const finalTree = tree(active());
    expect({ firstDivergence: firstDivergence?.action, tree: finalTree })
      .withContext(JSON.stringify({ delivery, firstDivergence, finalTree }))
      .toEqual({ firstDivergence: undefined, tree: movedTree });
    await expectArchived([], [], 'B after archive and restore archive writes');
  };

  for (const authorFirst of [true, false]) {
    it(`preserves the new parent when the server accepts ${authorFirst ? 'archive and restore' : 'reparent'} first`, async () => {
      const { author, harness } = fixture;
      const mover = await setup();
      const cursor = await mover.client.getLastServerSeq();
      const { archived, accepted } = await harness.as(author, archiveAndRestore);
      const moved = await harness.as(mover, async () => {
        expect(tree(active())).toEqual(originalTree);
        const entry = await moveChild();
        await expectMovedTree('B after local PROJECT/Batch');
        return entry;
      });

      const applier = spyOn(
        TestBed.inject(OperationApplierService),
        'applyOperations',
      ).and.callThrough();
      const fetch = spyOn(mover.client, 'downloadOps').and.callThrough();
      if (authorFirst) {
        await sync(author);
        await sync(mover);
        await sync(author);
      } else {
        await sync(mover);
        await sync(author);
        await sync(mover);
      }
      const rows = harness.server.rows.filter(({ serverSeq }) => serverSeq > cursor);
      const archiveThenRestore = [archived.op.id, accepted.ref.opId];
      expect(
        rows
          .filter(({ op }) => [...archiveThenRestore, moved.op.id].includes(op.id))
          .map(({ op }) => op.id),
      ).toEqual(
        authorFirst
          ? [...archiveThenRestore, moved.op.id]
          : [moved.op.id, ...archiveThenRestore],
      );
      const downloads = await Promise.all(
        fetch.calls.all().map(({ returnValue }) => returnValue),
      );
      const delivered = downloads.find(({ ops }) =>
        ops.some(({ op }) => op.id === archived.op.id),
      );
      expect(delivered?.ops.map(({ op }) => op.id)).toEqual(
        jasmine.arrayContaining(archiveThenRestore),
      );
      const batches = applier.calls
        .allArgs()
        .map(([ops]) => ops.map(({ id, actionType }) => ({ id, actionType })));
      expect(batches).toEqual(
        jasmine.arrayContaining([
          [{ id: moved.op.id, actionType: reparentAction }],
          jasmine.arrayContaining([
            { id: archived.op.id, actionType: archiveAction },
            { id: accepted.ref.opId, actionType: restoreAction },
          ]),
        ]),
      );

      await harness.as(author, async () => {
        await expectRemoteApplied(moved.op.id);
        expect(
          reductions.get(author)?.find(({ action }) => action === reparentAction),
        ).toEqual({
          action: reparentAction,
          before: originalTree,
          after: movedTree,
        });
        await expectMovedTree('A after receiving B’s ordinary reparent');
        await expectArchived([], [], 'A after reparent');
      });
      await harness.as(mover, async () => {
        await expectRemoteApplied(archived.op.id);
        await expectRemoteApplied(accepted.ref.opId);
        expect(
          reductions.get(mover)?.find(({ action }) => action === reparentAction),
        ).toEqual({
          action: reparentAction,
          before: originalTree,
          after: movedTree,
        });
        await expectArchivePrefixResult(mover, {
          accepted: rows.map(({ serverSeq, op }) => [
            serverSeq,
            op.id,
            op.actionType,
            op.entityType,
            getOpEntityIds(op),
          ]),
          batches,
        });
      });
    }, 25_000);
  }

  it('preserves the reparent when one download contains the accepted archive and restore prefix', async () => {
    const { author, harness } = fixture;
    const mover = await setup();
    await harness.as(mover, moveChild);
    const { archived, accepted } = await harness.as(author, archiveAndRestore);
    await sync(author);
    const fetch = spyOn(mover.client, 'downloadOps').and.callThrough();
    const applier = spyOn(
      TestBed.inject(OperationApplierService),
      'applyOperations',
    ).and.callThrough();
    const writes = observeArchiveWrites();
    expect((await download(mover)).kind).toBe('ops_processed');
    expect(fetch).toHaveBeenCalledTimes(1);
    const delivery = await fetch.calls.mostRecent().returnValue;
    const delivered = delivery.ops.map(({ op }) => ({
      id: op.id,
      actionType: op.actionType,
    }));
    const treeActions: readonly string[] = [archiveAction, restoreAction];
    expect(
      delivered.filter(({ actionType }) => treeActions.includes(actionType)),
    ).toEqual([
      { id: archived.op.id, actionType: archiveAction },
      { id: accepted.ref.opId, actionType: restoreAction },
    ]);
    expect(applier).toHaveBeenCalledTimes(1);
    expect(applier.calls.mostRecent().args[0].map(({ id }) => id)).toEqual(
      delivered.map(({ id }) => id),
    );
    await harness.as(mover, async () => {
      await expectRemoteApplied(archived.op.id);
      await expectRemoteApplied(accepted.ref.opId);
      await expectArchivePrefixResult(mover, { delivered, writes });
      expect(writes).toEqual([
        { action: flushAction, young: [], old: [] },
        { action: archiveAction, young: [rootId], old: [] },
        { action: restoreAction, young: [], old: [] },
      ]);
    });
  }, 25_000);

  it('keeps an active child at its new parent when only the accepted restore is downloaded', async () => {
    const { author, harness } = fixture;
    const mover = await setup();
    const originalChild = await harness.as(mover, () => {
      const child = active().entities[childId];
      if (!child) throw new Error('Missing the original child');
      return Promise.resolve(child);
    });
    await harness.as(author, fixture.archiveTree);
    await sync(author);
    await sync(mover);
    const cursor = await mover.client.getLastServerSeq();
    await harness.as(mover, async () => {
      await expectArchived(participantIds, [], 'B after downloading the archive');
      // Isolate restore from the archive reducer with the same child already active at Q.
      await harness.dispatch(
        addSubTask({
          task: { ...originalChild, parentId: destinationId },
          parentId: destinationId,
        }),
      );
      expect(active().entities[childId]?.parentId).toBe(destinationId);
      expect(active().entities[destinationId]?.subTaskIds).toEqual([childId]);
    });
    const accepted = await harness.as(author, reopen);
    await sync(author);
    const fetch = spyOn(mover.client, 'downloadOps').and.callThrough();
    expect((await download(mover)).kind).toBe('ops_processed');
    const delivery = await fetch.calls.mostRecent().returnValue;
    expect(fetch.calls.mostRecent().args[0]).toBe(cursor);
    expect(delivery.ops.map(({ op }) => [op.id, op.actionType])).toEqual([
      [accepted.ref.opId, restoreAction],
    ]);
    await harness.as(mover, async () => {
      await expectRemoteApplied(accepted.ref.opId);
      await expectMovedTree('B after applying only the accepted restore');
      await expectArchived([childId], [], 'B after applying the restore archive write');
    });
  }, 25_000);

  it('syncs the same ordinary reparent on its own', async () => {
    const { author, harness } = fixture;
    const mover = await setup();
    const entry = await harness.as(mover, moveChild);
    await sync(mover);
    await sync(author);
    await harness.as(author, async () => {
      await expectRemoteApplied(entry.op.id);
      await expectMovedTree('standalone reparent on A');
    });
    await harness.as(mover, () => expectMovedTree('standalone reparent on B'));
  }, 25_000);

  it('restores the full archive tree when it has no independent reparent', async () => {
    const { author, harness } = fixture;
    const reader = await setup();
    const { accepted } = await harness.as(author, archiveAndRestore);
    await sync(author);
    await sync(reader);
    await harness.as(reader, async () => {
      await expectRemoteApplied(accepted.ref.opId);
      await expectTree('standalone full restore on B');
      await expectArchived([], [], 'standalone full restore on B');
    });
    await harness.as(author, async () => {
      await expectTree('full restore before checking the original receipt');
      const proof = await log().readWeeklyExactUpload(accepted.ref.opId);
      if (!proof)
        throw new Error('Missing the exact upload acknowledgement for A’s restore');
      await expectSaved(accepted.ref, proof.confirmedAt);
      const root = active().entities[rootId];
      const changedNotes = 'Updated after the full restore';
      await harness.dispatch(
        TaskSharedActions.updateTask({
          task: { id: childId, changes: { notes: changedNotes } },
        }),
      );
      expect(active().entities[rootId]).toEqual(root);
      expect(active().entities[childId]?.notes).toBe(changedNotes);
      await expectArchived([], [], 'after an ordinary edit of the restored child');
      const receipt = await withWeeklyDocument((api) =>
        api.getWeeklyTaskSaveState(accepted.ref),
      );
      expect(receipt.state)
        .withContext('only the original root still matches')
        .toBe('superseded');
    });
  }, 25_000);
});
