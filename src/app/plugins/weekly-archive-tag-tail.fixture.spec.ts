import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { selectTagFeatureState } from '../features/tag/store/tag.reducer';
import type { Tag } from '../features/tag/tag.model';
import {
  ActionType,
  extractActionPayload,
  type Operation,
} from '../op-log/core/operation.types';
import { OperationWriteFlushService } from '../op-log/sync/operation-write-flush.service';
import {
  active,
  expectArchived,
  expectTree,
  log,
  participantIds,
  rootId,
} from './weekly-archive-cold-restore.fixture.spec';
import {
  acceptRestore,
  anchorId,
  archiveMove,
  closeTree,
  type fetchFresh,
  moveThroughTaskService,
  placement,
  readArchivePair,
  restoredPlacement,
  syncDevice,
  uploadSnapshot,
  type useColdTailHarness,
  wirePayload,
} from './weekly-archive-cold-tail.fixture.spec';

const nextTitle = 'Renamed separate task';
const tagTitle = 'Ordinary archive tag';
const readTag = (id: string): Tag | undefined =>
  TestBed.inject(Store).selectSignal(selectTagFeatureState)().entities[id];

interface PublishedTail {
  tagId: string | undefined;
  renameOp: Operation | undefined;
  move: Operation;
  restore: Operation;
  acceptedOrder: string[];
}

export const publishTaggedTail = async (
  fixture: ReturnType<typeof useColdTailHarness>,
  { tagged, rename }: { tagged: boolean; rename: boolean },
): Promise<PublishedTail> => {
  const { author, harness } = fixture;
  const { tagId, move } = await harness.as(author, async () => {
    await uploadSnapshot(author);
    const createdTag = tagged ? fixture.tags.addTag({ title: tagTitle }) : undefined;
    await closeTree(fixture, Date.now() - 3_600_000, createdTag ? [createdTag] : []);
    const entries = await moveThroughTaskService(fixture);
    const archiveEntry = entries.find(({ op }) => op.actionType === archiveMove);
    if (!archiveEntry) throw new Error('Missing author archive move');
    await expectArchived(participantIds, [], 'author before restore');
    const [young] = await readArchivePair();
    expect(young?.task.entities[rootId]?.tagIds).toEqual(createdTag ? [createdTag] : []);
    return { tagId: createdTag, move: archiveEntry.op };
  });
  await syncDevice(harness, author);
  const warm = await fixture.start('ArchiveWarmTagTail');
  await syncDevice(harness, warm);
  await harness.as(warm, () => expectArchived(participantIds, [], 'warm before restore'));
  const entry = await acceptRestore(harness, author);

  let renameOp: Operation | undefined;
  if (rename) {
    renameOp = await harness.as(author, async () => {
      const before = await log().getLastSeq();
      await fixture.tasks.update(anchorId, { title: nextTitle });
      await TestBed.inject(OperationWriteFlushService).flushPendingWrites();
      const rows = await log().getOpsAfterSeq(before);
      expect(rows).toHaveSize(1);
      const row = rows.at(0);
      if (!row) throw new Error('Missing ordinary title update in author OPS');
      expect(row.op.actionType).toBe(ActionType.TASK_SHARED_UPDATE);
      expect(row.op.entityId).toBe(anchorId);
      expect(extractActionPayload(row.op.payload)['task']).toEqual({
        id: anchorId,
        changes: { title: nextTitle },
      });
      return row.op;
    });
    await syncDevice(harness, author);
  }
  await syncDevice(harness, warm);
  for (const device of [author, warm]) {
    await harness.as(device, async () => {
      await expectTree(device.name);
      await expectArchived([], [], device.name);
      expect(active().entities[rootId]?.tagIds).toEqual(tagId ? [tagId] : []);
      expect(active().entities[anchorId]?.title).toBe(rename ? nextTitle : anchorId);
    });
  }
  return {
    tagId,
    renameOp,
    move,
    restore: entry.op,
    acceptedOrder: harness.server.rows.map(({ op }) => op.id),
  };
};

export const expectRenamedTaskAndTag = async (
  delivery: Awaited<ReturnType<typeof fetchFresh>>,
  { move, restore, renameOp, tagId, acceptedOrder }: PublishedTail,
): Promise<void> => {
  const { ops } = delivery.response;
  expect(ops.map(({ op }) => op.id)).toEqual(acceptedOrder);
  const originals = [move, restore, ...(renameOp ? [renameOp] : [])];
  expect(
    ops
      .filter(({ op }) => originals.some(({ id }) => id === op.id))
      .map(({ op }) => [op.id, op.actionType, op.payload]),
  ).toEqual(
    originals.map(({ id, actionType, payload }) => [
      id,
      actionType,
      wirePayload(payload),
    ]),
  );
  expect(ops.slice(renameOp ? -2 : -1).map(({ op }) => op.id)).toEqual(
    renameOp ? [restore.id, renameOp.id] : [restore.id],
  );
  expect(active().entities[anchorId]?.title).toBe(renameOp ? nextTitle : anchorId);
  if (renameOp)
    expect((await log().getOpById(renameOp.id))?.applicationStatus).toBe('applied');
  if (tagId) expect(readTag(tagId)?.title).toBe(tagTitle);
  const actual = {
    placement: await placement(),
    tags: active().entities[rootId]?.tagIds,
    status: delivery.restoreStatus,
  };
  expect(actual)
    .withContext(
      JSON.stringify({
        outcome: delivery.outcome,
        reducerFailures: delivery.reducerFailures,
        actual,
        archivedRootTags: (await readArchivePair())[0]?.task.entities[rootId]?.tagIds,
      }),
    )
    .toEqual({
      placement: restoredPlacement(),
      tags: tagId ? [tagId] : [],
      status: 'applied',
    });
};
