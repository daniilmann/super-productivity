import { TestBed } from '@angular/core/testing';
import { addSubTask, moveSubTask } from '../features/tasks/store/task.actions';
import { extractFullStateFromPayload } from '../op-log/core/operation.types';
import { OperationLogSyncService } from '../op-log/sync/operation-log-sync.service';
import { archive } from '../op-log/testing/integration/weekly-restore-replay.fixture.spec';
import {
  active,
  childId,
  log,
  restore,
  rootId,
  task,
  useArchiveRestoreHarness,
} from './weekly-archive-cold-restore.fixture.spec';
import { withWeeklyDocument } from './weekly-archive-reopen-document.fixture.spec';

describe('ordinary task actions and snapshot upload', () => {
  const fixture = useArchiveRestoreHarness();

  it('syncs an ordinary reparent without leaving the child under its old parent', async () => {
    const { harness, author, start, addRoot } = fixture;
    const reader = await start('ReparentReader');
    const destination = 'new-parent';
    await harness.as(author, async () => {
      await addRoot(task(rootId));
      await addRoot(task(destination));
      await harness.dispatch(
        addSubTask({ task: task(childId, { parentId: rootId }), parentId: rootId }),
      );
    });
    expect(await harness.sync(author)).toBeTrue();
    expect(await harness.sync(reader)).toBeTrue();
    await harness.as(author, () =>
      harness.dispatch(
        moveSubTask({
          taskId: childId,
          srcTaskId: rootId,
          targetTaskId: destination,
          afterTaskId: null,
        }),
      ),
    );
    expect(await harness.sync(author)).toBeTrue();
    expect(await harness.sync(reader)).toBeTrue();
    for (const device of [author, reader]) {
      await harness.as(device, () => {
        const { entities } = active();
        expect(entities[rootId]?.subTaskIds).toEqual([]);
        expect(entities[destination]?.subTaskIds).toEqual([childId]);
        expect(entities[childId]?.parentId).toBe(destination);
        return Promise.resolve();
      });
    }
  }, 20_000);

  it('receives a full snapshot upload ACK for the state containing the restored tree', async () => {
    const { harness, author, seedSplitTree } = fixture;
    await harness.as(author, async () => {
      await seedSplitTree(false);
      const { ref } = await restore();
      const upload = spyOn(author.client, 'uploadSnapshot').and.callThrough();
      const regular = spyOn(author.client, 'uploadOps').and.callThrough();
      expect(
        await TestBed.inject(OperationLogSyncService).forceUploadLocalState(
          author.client,
        ),
      ).toEqual({ hasUnresolvedOps: false });
      expect(upload).toHaveBeenCalledTimes(1);
      const sent = upload.calls.mostRecent();
      const result = await sent.returnValue;
      const snapshot = harness.server.rows.find(
        ({ serverSeq }) => serverSeq === result.serverSeq,
      );
      if (!snapshot) throw new Error('Expected the server row for the full state ACK');
      expect(result.accepted).toBeTrue();
      expect(snapshot.op.id).toBe(sent.args[6]);
      expect(snapshot.op.opType).toBe('SYNC_IMPORT');
      expect(JSON.parse(JSON.stringify(sent.args[0])) as unknown).toEqual(
        extractFullStateFromPayload(snapshot.op.payload),
      );
      expect(sent.args[0]).toEqual(
        jasmine.objectContaining({
          task: jasmine.objectContaining({
            entities: jasmine.objectContaining({
              [rootId]: jasmine.objectContaining({
                id: rootId,
                isDone: false,
                subTaskIds: [childId],
              }),
              [childId]: jasmine.objectContaining({
                id: childId,
                isDone: true,
                parentId: rootId,
              }),
            }),
          }),
          archiveYoung: jasmine.objectContaining({ task: archive().task }),
          archiveOld: jasmine.objectContaining({ task: archive().task }),
        }),
      );
      expect(
        regular.calls.allArgs().flatMap(([ops]) => ops.map(({ id }) => id)),
      ).not.toContain(ref.opId);
      expect((await log().getOpById(snapshot.op.id))?.syncedAt).toEqual(
        jasmine.any(Number),
      );
      const receipt = await withWeeklyDocument((api) => api.getWeeklyTaskSaveState(ref));
      expect(receipt)
        .withContext('original restore proof after the full snapshot ACK')
        .toEqual(jasmine.objectContaining({ state: 'saved', resultId: ref.resultId }));
    });
  }, 20_000);
});
