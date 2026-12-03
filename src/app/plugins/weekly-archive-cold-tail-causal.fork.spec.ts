import { TestBed } from '@angular/core/testing';
import { ARCHIVE_TASK_YOUNG_TO_OLD_THRESHOLD } from '../features/archive/archive.service';
import { IncompleteRemoteOperationsError } from '../op-log/core/errors/sync-errors';
import { RemoteOpsProcessingService } from '../op-log/sync/remote-ops-processing.service';
import { syncOpToOperation } from '../op-log/sync/operation-sync.util';
import type { FuzzDevice } from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import {
  archives,
  expectArchived,
  expectTree,
  log,
  participantIds,
} from './weekly-archive-cold-restore.fixture.spec';
import {
  acceptRestore,
  anchorId,
  archiveFlush,
  archiveMove,
  archiveRestore,
  closeTree,
  download,
  fetchFresh,
  moveThroughTaskService,
  placement,
  readArchivePair,
  restoredPlacement,
  syncDevice,
  uploadSnapshot,
  useColdTailHarness,
  wirePayload,
} from './weekly-archive-cold-tail.fixture.spec';
import {
  publishTaggedTail,
  expectRenamedTaskAndTag,
} from './weekly-archive-tag-tail.fixture.spec';

interface PageRow {
  serverSeq: number;
  action: string;
  id: string;
}

interface ReplayPage {
  rows: PageRow[];
  failure: string | undefined;
}

const replayPage = async (
  device: FuzzDevice,
  cursor: number,
  limit: number,
): Promise<ReplayPage> => {
  const page = await device.client.downloadOps(cursor, device.clientId, limit);
  let failure: string | undefined;
  try {
    await TestBed.inject(RemoteOpsProcessingService).processRemoteOps(
      page.ops.map(({ op }) => syncOpToOperation(op)),
    );
  } catch (error) {
    if (!(error instanceof IncompleteRemoteOperationsError)) throw error;
    failure = error.message;
  }
  return {
    rows: page.ops.map(({ serverSeq, op }) => ({
      serverSeq,
      action: op.actionType,
      id: op.id,
    })),
    failure,
  };
};

describe('cold archive causal RED', () => {
  const fixture = useColdTailHarness();

  it('captures move before its own flush and restores the old tree in one response and across archive batches', async () => {
    const { harness, author, start } = fixture;
    await harness.as(author, () => uploadSnapshot(author));
    const split = await start('ArchiveSplit');
    await syncDevice(harness, split);
    const prefixCursor = await split.client.getLastServerSeq();

    const { captured, pair, beforeRestore } = await harness.as(author, async () => {
      const oldDate = Date.now() - ARCHIVE_TASK_YOUNG_TO_OLD_THRESHOLD - 86_400_000;
      await closeTree(fixture, oldDate);
      const operations = await moveThroughTaskService(fixture);
      const archivedPlacement = await placement();
      await expectArchived([], participantIds, 'author before restore');
      expect(archivedPlacement.active).toEqual([anchorId]);
      const archivePair = await readArchivePair();
      expect(archivePair[1]?.task.entities).toEqual(
        jasmine.objectContaining(
          Object.fromEntries(
            participantIds.map((id) => [
              id,
              jasmine.objectContaining({ id, doneOn: oldDate }),
            ]),
          ),
        ),
      );
      return {
        captured: operations,
        pair: archivePair,
        beforeRestore: archivedPlacement,
      };
    });
    await syncDevice(harness, author);
    const archiveRows = harness.server.rows.filter(({ op }) =>
      captured.some(({ op: original }) => original.id === op.id),
    );
    expect(archiveRows.map(({ op }) => [op.id, op.actionType, op.payload])).toEqual(
      captured.map(({ op }) => [op.id, op.actionType, wirePayload(op.payload)]),
    );
    expect(captured.map(({ source }) => source)).toEqual(['local', 'local']);

    const warm = await start('ArchiveWarmWithOldCopy');
    await syncDevice(harness, warm);
    const warmCursor = await warm.client.getLastServerSeq();
    await harness.as(warm, async () => {
      const [young, old] = pair;
      if (!young || !old) throw new Error('Missing the pre-restore author archive pair');
      // This peer already has the author's actual archive pair when it sees restore.
      await archives().saveArchivesAtomic(young, old);
      await expectArchived([], participantIds, 'warm peer with the known archive pair');
    });

    const entry = await acceptRestore(harness, author);
    const afterRestore = await harness.as(author, placement);
    expect(afterRestore).toEqual(restoredPlacement());
    await harness.as(warm, async () => {
      const fetch = spyOn(warm.client, 'downloadOps').and.callThrough();
      await download(warm, false);
      expect(fetch.calls.mostRecent().args[0]).toBe(warmCursor);
      expect(
        (await fetch.calls.mostRecent().returnValue).ops.map(({ op }) => op.id),
      ).toEqual([entry.op.id]);
      await expectTree('warm peer with the old copy restored');
      await expectArchived([], [], 'warm peer after restore');
    });

    const cold = await start('ArchiveColdOldDates');
    await harness.as(cold, async () => {
      expect(await placement()).toEqual({
        active: [],
        young: [],
        old: [],
        rootChildren: undefined,
        childParent: undefined,
      });
      const delivery = await fetchFresh(cold, entry.op);
      const { ops } = delivery.response;
      expect(ops.map(({ op }) => op.id)).toEqual(
        harness.server.rows.map(({ op }) => op.id),
      );
      expect(ops.slice(-3).map(({ op }) => [op.id, op.payload])).toEqual([
        ...captured.map(({ op }) => [op.id, wirePayload(op.payload)]),
        [entry.op.id, wirePayload(entry.op.payload)],
      ]);
      const coldPlacement = await placement();
      const observed = JSON.stringify({
        authorBeforeRestore: beforeRestore,
        authorAfterRestore: afterRestore,
        cold: coldPlacement,
        restoreStatus: delivery.restoreStatus,
        outcome: delivery.outcome,
        reducerFailures: delivery.reducerFailures,
      });
      expect(archiveRows.map(({ op }) => op.actionType))
        .withContext(observed)
        .toEqual([archiveMove, archiveFlush]);
      expect({ placement: coldPlacement, status: delivery.restoreStatus })
        .withContext(observed)
        .toEqual({ placement: restoredPlacement(), status: 'applied' });
    });

    await harness.as(split, async () => {
      const firstArchive = archiveRows.at(0);
      if (!firstArchive) throw new Error('Missing accepted archive operations');
      const prefix = await replayPage(
        split,
        prefixCursor,
        firstArchive.serverSeq - prefixCursor - 1,
      );
      expect(prefix.failure).toBeUndefined();
      const firstPage = await replayPage(
        split,
        prefix.rows.at(-1)?.serverSeq ?? prefixCursor,
        1,
      );
      expect(firstPage.failure).toBeUndefined();
      const first = firstPage.rows.at(0);
      if (!first) throw new Error('Missing the first archive page');
      const afterFirst = await placement();
      const secondPage = await replayPage(split, first.serverSeq, 1);
      expect(secondPage.failure).toBeUndefined();
      const second = secondPage.rows.at(0);
      if (!second) throw new Error('Missing the second archive page');
      const afterSecond = await placement();
      const restorePage = await replayPage(split, second.serverSeq, 1);
      const last = restorePage.rows.at(0);
      const afterLast = await placement();
      const restoreRow = await log().getOpById(entry.op.id);
      expect([first.id, second.id, last?.id]).toEqual([
        ...captured.map(({ op }) => op.id),
        entry.op.id,
      ]);
      const observed = JSON.stringify({
        order: [first.action, second.action, last?.action],
        afterFirst,
        afterSecond,
        afterLast,
        restoreStatus: restoreRow?.applicationStatus,
        failure: restorePage.failure,
      });
      expect([first.action, second.action, last?.action])
        .withContext(observed)
        .toEqual([archiveMove, archiveFlush, archiveRestore]);
      expect([afterFirst, afterSecond, afterLast])
        .withContext(observed)
        .toEqual([
          {
            active: [anchorId],
            young: [...participantIds].sort(),
            old: [],
            rootChildren: undefined,
            childParent: undefined,
          },
          {
            active: [anchorId],
            young: [],
            old: [...participantIds].sort(),
            rootChildren: undefined,
            childParent: undefined,
          },
          restoredPlacement(),
        ]);
      expect(restoreRow?.op.payload)
        .withContext(observed)
        .toEqual(wirePayload(entry.op.payload));
      expect(restoreRow?.applicationStatus).withContext(observed).toBe('applied');
    });
  }, 25_000);

  it('restores a tagged tree when the next operation renames another task in the same response', async () => {
    const tail = await publishTaggedTail(fixture, { tagged: true, rename: true });
    const cold = await fixture.start('ArchiveColdTagRename');
    await fixture.harness.as(cold, async () => {
      const delivery = await fetchFresh(cold, tail.restore);
      await expectRenamedTaskAndTag(delivery, tail);
    });
  }, 25_000);
});
