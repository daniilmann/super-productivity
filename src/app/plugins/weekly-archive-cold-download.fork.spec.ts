import { TestBed } from '@angular/core/testing';
import { ArchiveOperationHandler } from '../op-log/apply/archive-operation-handler.service';
import { OperationApplierService } from '../op-log/apply/operation-applier.service';
import { ActionType, extractFullStateFromPayload } from '../op-log/core/operation.types';
import { STORE_NAMES } from '../op-log/persistence/db-keys.const';
import type { RestoreEvidence } from '../op-log/persistence/weekly-restore-evidence';
import { OperationLogSyncService } from '../op-log/sync/operation-log-sync.service';
import { SyncSessionValidationService } from '../op-log/sync/sync-session-validation.service';
import { archive } from '../op-log/testing/integration/weekly-restore-replay.fixture.spec';
import {
  active,
  archives,
  childId,
  expectArchived,
  expectSaved,
  expectTree,
  log,
  participantIds,
  restore,
  rootId,
  task,
  useArchiveRestoreHarness,
} from './weekly-archive-cold-restore.fixture.spec';

const olderId = 'already-archived';
const olderDoneOn = Date.parse('2026-06-26T14:00:00Z');

describe('ordinary archive restore in a fresh download', () => {
  const fixture = useArchiveRestoreHarness();

  for (const treeInSnapshot of [false, true]) {
    it(`applies a fresh download with the tree first placed in ${treeInSnapshot ? 'the snapshot' : 'the archive tail'}`, async () => {
      const { harness, author, boot, start, createAndArchiveTree } = fixture;
      const warm = await start('ArchiveWarm');
      await harness.as(author, async () => {
        await archives().saveArchivesAtomic(
          archive(task(olderId, { isDone: true, doneOn: olderDoneOn })),
          archive(),
        );
        if (treeInSnapshot) await createAndArchiveTree();
        expect(
          await TestBed.inject(OperationLogSyncService).forceUploadLocalState(
            author.client,
          ),
        ).toEqual({ hasUnresolvedOps: false });
      });
      const snapshot = harness.server.rows.find(({ op }) => op.opType === 'SYNC_IMPORT');
      if (!snapshot) throw new Error('Expected the initial server snapshot');
      const payload = extractFullStateFromPayload(snapshot.op.payload);
      expect(payload).toEqual(
        jasmine.objectContaining({
          task: jasmine.objectContaining({ ids: ['snapshot-anchor'] }),
          archiveYoung: jasmine.objectContaining({
            task: jasmine.objectContaining({
              ids: jasmine.arrayWithExactContents(
                treeInSnapshot ? participantIds : [olderId],
              ),
            }),
          }),
          archiveOld: jasmine.objectContaining({
            task: jasmine.objectContaining({ ids: treeInSnapshot ? [olderId] : [] }),
          }),
        }),
      );
      if (!treeInSnapshot) await harness.as(author, createAndArchiveTree);
      expect(await harness.sync(author)).toBeTrue();
      expect(await harness.sync(warm)).toBeTrue();
      const cursor = await warm.client.getLastServerSeq();
      await harness.as(warm, async () => {
        await expectArchived(
          participantIds,
          [olderId],
          'warm peer after the preceding archive flush',
        );
        expect(active().ids).toEqual(['snapshot-anchor']);
      });

      const upload = spyOn(author.client, 'uploadOps').and.callThrough();
      const accepted = await harness.as(author, restore);
      expect(await harness.sync(author)).toBeTrue();
      const responses = await Promise.all(
        upload.calls.all().map(({ returnValue }) => returnValue),
      );
      const ack = responses
        .flatMap(({ results }) => results)
        .filter(({ opId }) => opId === accepted.ref.opId);
      expect(ack).toEqual([
        jasmine.objectContaining({ accepted: true, serverSeq: cursor + 1 }),
      ]);
      await harness.as(author, async () => {
        const entry = await log().getOpById(accepted.ref.opId);
        const proof = await log().readWeeklyExactUpload(accepted.ref.opId);
        if (!entry || !proof)
          throw new Error(
            'Expected the original author row and its upload acknowledgement',
          );
        expect(proof).toEqual(
          jasmine.objectContaining({
            opId: entry.op.id,
            clientId: author.clientId,
            seq: entry.seq,
          }),
        );
        await expectSaved(accepted.ref, proof.confirmedAt);
        await expectTree('author after the real upload ACK');
      });
      expect(await harness.sync(warm)).toBeTrue();
      await harness.as(warm, async () => {
        await expectTree('warm download after the archive cursor');
        await expectArchived([], [olderId], 'warm download after the archive cursor');
      });

      const cold = await start('ArchiveCold');
      const fetch = spyOn(cold.client, 'downloadOps').and.callThrough();
      const apply = spyOn(
        TestBed.inject(OperationApplierService),
        'applyOperations',
      ).and.callThrough();
      const effect = spyOn(
        TestBed.inject(ArchiveOperationHandler),
        'handleOperation',
      ).and.callThrough();
      await harness.as(cold, async () => {
        expect(active().ids).toEqual([]);
        await expectArchived([], [], 'before the fresh download');
        await TestBed.inject(SyncSessionValidationService).withSession(() =>
          TestBed.inject(OperationLogSyncService).downloadRemoteOps(cold.client, {
            isNeverSynced: true,
            keepDecryptedPrefix: true,
          }),
        );

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.calls.mostRecent().args[0]).toBe(0);
        const response = await fetch.calls.mostRecent().returnValue;
        const batch = response.ops.map(({ op }) => op);
        const expectedOrder = [
          snapshot.op.actionType,
          ...(treeInSnapshot
            ? []
            : [
                ActionType.TASK_SHARED_ADD,
                ActionType.TASK_ADD_SUB,
                ActionType.TASK_SHARED_UPDATE,
                ActionType.TASK_SHARED_UPDATE,
                ActionType.ARCHIVE_FLUSH_YOUNG_TO_OLD,
                ActionType.TASK_SHARED_MOVE_TO_ARCHIVE,
              ]),
          ActionType.TASK_SHARED_RESTORE,
        ];
        expect(batch.map(({ actionType }) => actionType)).toEqual(expectedOrder);
        if (!treeInSnapshot) {
          expect(batch.slice(1, 5).map(({ entityId }) => entityId)).toEqual([
            rootId,
            childId,
            rootId,
            childId,
          ]);
        }
        expect(batch[0]).toEqual(
          jasmine.objectContaining({
            id: snapshot.op.id,
            opType: 'SYNC_IMPORT',
            payload: snapshot.op.payload,
          }),
        );
        expect(
          response.ops
            .filter(({ serverSeq }) => serverSeq > cursor)
            .map(({ op }) => op.id),
        ).toEqual([accepted.ref.opId]);
        expect(apply).toHaveBeenCalledTimes(1);
        expect(apply.calls.mostRecent().args[0].map(({ id }) => id)).toEqual(
          batch.map(({ id }) => id),
        );
        const applied = await apply.calls.mostRecent().returnValue;
        expect(effect.calls.allArgs().map(([action]) => action.type)).toEqual(
          applied.appliedOps.map(({ actionType }) => actionType),
        );
        const failures =
          applied.reducerFailures?.map(({ op, error }) => [op.id, error.message]) ?? [];
        const phase = `fresh download, reducer failures ${JSON.stringify(failures)}`;
        const entry = await log().getOpById(accepted.ref.opId);
        expect(entry)
          .withContext(phase)
          .toEqual(
            jasmine.objectContaining({
              source: 'remote',
              applicationStatus: 'applied',
              op: jasmine.objectContaining({
                id: accepted.ref.opId,
                actionType: ActionType.TASK_SHARED_RESTORE,
              }),
            }),
          );
        expect(entry?.rejectedAt).withContext(phase).toBeUndefined();
        expect(entry?.reducerRejectedAt).withContext(phase).toBeUndefined();
        const checkpoint = await cold.db.get<RestoreEvidence>(
          STORE_NAMES.META,
          `weekly_restore:${accepted.ref.opId}`,
        );
        expect(checkpoint)
          .withContext(phase)
          .toEqual(
            jasmine.objectContaining({
              opId: accepted.ref.opId,
              seq: entry?.seq,
              completed: { young: true, old: true },
            }),
          );
        await expectTree(phase);
        await expectArchived([], [olderId], phase);
      });

      await boot(cold);
      await harness.as(cold, async () => {
        await expectTree('local hydration of the already downloaded batch');
        await expectArchived(
          [],
          [olderId],
          'local hydration of the already downloaded batch',
        );
      });
    }, 25_000);
  }
});
