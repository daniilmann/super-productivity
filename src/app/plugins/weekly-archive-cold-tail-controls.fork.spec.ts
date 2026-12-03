import { ARCHIVE_TASK_YOUNG_TO_OLD_THRESHOLD } from '../features/archive/archive.service';
import {
  extractFullStateFromPayload,
  type OperationLogEntry,
} from '../op-log/core/operation.types';
import {
  expectArchived,
  participantIds,
  task,
} from './weekly-archive-cold-restore.fixture.spec';
import {
  acceptRestore,
  archiveFlush,
  archiveMove,
  closeTree,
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
  expectRenamedTaskAndTag,
  publishTaggedTail,
} from './weekly-archive-tag-tail.fixture.spec';

const otherId = 'independent-archive-task';
const flushActionName: string = archiveFlush;
const archiveActionNames: readonly string[] = [archiveMove, archiveFlush];

describe('cold archive green controls', () => {
  const fixture = useColdTailHarness();

  const archiveOtherTask = async (): Promise<OperationLogEntry[]> => {
    await fixture.addRoot(task(otherId));
    await fixture.tasks.update(otherId, {
      isDone: true,
      doneOn: Date.now(),
    });
    return moveThroughTaskService(fixture, otherId);
  };

  it('restores a recently completed tree even when its native archive call also flushes', async () => {
    const tail = await publishTaggedTail(fixture, { tagged: true, rename: false });
    const cold = await fixture.start('ArchiveColdTagNoRename');
    await fixture.harness.as(cold, async () => {
      const delivery = await fetchFresh(cold, tail.restore);
      expect(
        delivery.response.ops.filter(({ op }) => op.actionType === flushActionName),
      ).toHaveSize(1);
      await expectRenamedTaskAndTag(delivery, tail);
    });
  }, 25_000);

  it('restores the untagged tree with the same subsequent rename', async () => {
    const tail = await publishTaggedTail(fixture, { tagged: false, rename: true });
    const cold = await fixture.start('ArchiveColdUntaggedRename');
    await fixture.harness.as(cold, async () => {
      const delivery = await fetchFresh(cold, tail.restore);
      await expectRenamedTaskAndTag(delivery, tail);
    });
  }, 25_000);

  it('keeps an earlier flush independent of a later old tree archived into young', async () => {
    const { author, harness } = fixture;
    const { earlier, later } = await harness.as(author, async () => {
      await uploadSnapshot(author);
      await closeTree(
        fixture,
        Date.now() - ARCHIVE_TASK_YOUNG_TO_OLD_THRESHOLD - 86_400_000,
      );
      const unrelatedOps = await archiveOtherTask();
      expect(unrelatedOps.map(({ op }) => op.actionType)).toEqual(
        jasmine.arrayWithExactContents([archiveMove, archiveFlush]),
      );
      const treeOps = await moveThroughTaskService(fixture);
      expect(treeOps.map(({ op }) => op.actionType)).toEqual([archiveMove]);
      await expectArchived(
        [...participantIds, otherId],
        [],
        'author with independent earlier flush',
      );
      return { earlier: unrelatedOps, later: treeOps };
    });
    await syncDevice(harness, author);
    const entry = await acceptRestore(harness, author);
    const cold = await fixture.start('ArchiveColdIndependentFlush');
    await harness.as(cold, async () => {
      const delivery = await fetchFresh(cold, entry.op);
      const originalArchiveOps = [...earlier, ...later].map(({ op }) => op.id);
      expect(
        delivery.response.ops
          .filter(({ op }) => archiveActionNames.includes(op.actionType))
          .map(({ op }) => op.id),
      ).toEqual(originalArchiveOps);
      expect(delivery.response.ops.at(-1)?.op.id).toBe(entry.op.id);
      expect(delivery.restoreStatus).toBe('applied');
      expect(await placement()).toEqual(restoredPlacement([otherId]));
      await expectArchived([otherId], [], 'independent archived task survives');
    });
  }, 25_000);

  it('restores from a normal snapshot containing the actual pair produced by the archive writer', async () => {
    const { author, harness } = fixture;
    await harness.as(author, () => uploadSnapshot(author));
    const { captured, pairs } = await harness.as(author, async () => {
      await closeTree(
        fixture,
        Date.now() - ARCHIVE_TASK_YOUNG_TO_OLD_THRESHOLD - 86_400_000,
      );
      const archiveOps = await moveThroughTaskService(fixture);
      expect(archiveOps.map(({ op }) => op.actionType)).toEqual(
        jasmine.arrayWithExactContents([archiveFlush, archiveMove]),
      );
      expect((await archiveOtherTask()).map(({ op }) => op.actionType)).toEqual([
        archiveMove,
      ]);
      await expectArchived(
        [otherId],
        participantIds,
        'actual archive pair before the snapshot',
      );
      const archivePair = await readArchivePair();
      return { captured: archiveOps, pairs: archivePair };
    });
    await syncDevice(harness, author);
    const preSnapshotLog = harness.server.rows.filter(({ op }) =>
      captured.some(({ op: original }) => original.id === op.id),
    );
    expect(preSnapshotLog.map(({ op }) => [op.id, op.actionType, op.payload])).toEqual(
      captured.map(({ op }) => [op.id, op.actionType, wirePayload(op.payload)]),
    );
    await harness.as(author, () => uploadSnapshot(author));
    const entry = await acceptRestore(harness, author);
    const cold = await fixture.start('ArchiveColdKnownLegacyPair');
    await harness.as(cold, async () => {
      const delivery = await fetchFresh(cold, entry.op);
      const snapshot = delivery.response.ops.at(0);
      const restored = delivery.response.ops.at(1);
      if (!snapshot) throw new Error('Missing author snapshot');
      expect(delivery.response.ops).toHaveSize(2);
      expect(snapshot.op.opType).toBe('SYNC_IMPORT');
      expect(restored?.op.id).toBe(entry.op.id);
      expect(restored?.op.payload).toEqual(wirePayload(entry.op.payload));
      const state = extractFullStateFromPayload(snapshot.op.payload);
      expect(wirePayload([state.archiveYoung, state.archiveOld])).toEqual(
        wirePayload(pairs),
      );
      expect(
        delivery.response.ops.some(({ op }) =>
          captured.some(({ op: original }) => op.id === original.id),
        ),
      ).toBeFalse();
      expect(delivery.restoreStatus).toBe('applied');
      expect(await placement()).toEqual(restoredPlacement([otherId]));
      await expectArchived([otherId], [], 'legacy pair after restore');
    });
  }, 25_000);
});
