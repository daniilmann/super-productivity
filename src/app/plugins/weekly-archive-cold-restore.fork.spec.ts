import { TestBed } from '@angular/core/testing';
import type { WeeklyTaskCommand } from '@super-productivity/plugin-api';
import { OpLog } from '../core/log';
import { extractActionPayload } from '../op-log/core/operation.types';
import { STORE_NAMES } from '../op-log/persistence/db-keys.const';
import { OperationLogSnapshotService } from '../op-log/persistence/operation-log-snapshot.service';
import {
  active,
  archives,
  childId,
  expectArchived,
  expectTree,
  log,
  originalRestore,
  participantIds,
  readIntent,
  restoreRows,
  submit,
  useArchiveRestoreHarness,
} from './weekly-archive-cold-restore.fixture.spec';
import { withWeeklyDocument } from './weekly-archive-reopen-document.fixture.spec';

describe('ordinary archive restore during local hydration', () => {
  const fixture = useArchiveRestoreHarness();

  for (const snapshotPosition of ['before', 'after'] as const) {
    it(`finishes an interrupted local restore on boot from the snapshot ${snapshotPosition} it`, async () => {
      const { harness, author, boot, seedSplitTree } = fixture;
      const stopped = await harness.as(author, async () => {
        await seedSplitTree(true);
        const snapshot = TestBed.inject(OperationLogSnapshotService);
        const before = await log().getLastSeq();
        if (snapshotPosition === 'before')
          expect(await snapshot.saveCurrentStateAsSnapshot()).toBeTrue();

        const transact = author.db.transaction.bind(author.db);
        let attemptedOldCommits = 0;
        const interrupted = spyOn(author.db, 'transaction').and.callFake(
          (stores, mode, run) => {
            if (mode === 'readwrite' && stores.includes(STORE_NAMES.ARCHIVE_OLD)) {
              attemptedOldCommits++;
              return Promise.reject(
                new Error('interrupted before the old archive commit'),
              );
            }
            return transact(stores, mode, run);
          },
        );
        let intent: WeeklyTaskCommand | undefined;
        try {
          await expectAsync(
            withWeeklyDocument(async (api) => {
              intent = await readIntent(api);
              return submit(api, intent);
            }),
          ).toBeRejected();
        } finally {
          interrupted.and.callThrough();
        }
        if (!intent) throw new Error('Expected to submit the public restore intent');
        expect(attemptedOldCommits).toBe(1);
        const original = await originalRestore(before);
        expect(original.applicationStatus).toBe('archive_pending');
        const checkpoint = await archives().readLocalRestoreCheckpoint(original);
        expect(checkpoint).toEqual(
          jasmine.objectContaining({
            opId: original.op.id,
            clientId: author.clientId,
            seq: original.seq,
            completed: { young: true, old: false },
          }),
        );
        await expectTree('before restarting the author');
        await expectArchived([], [childId], 'after the young commit');

        if (snapshotPosition === 'after')
          expect(await snapshot.saveCurrentStateAsSnapshot()).toBeTrue();
        const saved = await log().loadStateCache();
        if (!saved) throw new Error('Expected the real persisted boot snapshot');
        const anchor = snapshotPosition === 'before' ? before : original.seq;
        expect(saved.lastAppliedOpSeq).toBe(anchor);
        expect(saved.state).toEqual(
          jasmine.objectContaining({
            task: jasmine.objectContaining({
              ids: jasmine.arrayWithExactContents(
                snapshotPosition === 'before'
                  ? ['snapshot-anchor']
                  : ['snapshot-anchor', ...participantIds],
              ),
            }),
          }),
        );
        expect((await log().getOpsAfterSeq(anchor)).map(({ seq }) => seq)).toEqual(
          snapshotPosition === 'before' ? [original.seq] : [],
        );
        const tree = participantIds.map((id) => active().entities[id]);
        return { before, original, intent, checkpoint, anchor, tree };
      });

      const tail = spyOn(log(), 'getOpsAfterSeq').and.callThrough();
      const errors = spyOn(OpLog, 'err').and.callThrough();
      const bootError = await boot(author).then(
        () => undefined,
        (error: unknown) => error,
      );
      const causes = errors.calls
        .allArgs()
        .filter(
          ([message]) =>
            message === 'OperationLogHydratorService: Error during hydration',
        )
        .map(([, cause]) => String(cause));
      expect(bootError).withContext(causes.join(', ')).toBeUndefined();
      expect(tail).toHaveBeenCalledWith(stopped.anchor);
      const retry = await harness.as(author, async () => {
        await expectTree('after boot, before public retry');
        expect(participantIds.map((id) => active().entities[id])).toEqual(stopped.tree);
        await expectArchived([], [], 'after boot, before public retry');
        const entry = await originalRestore(stopped.before);
        expect(entry.op).toEqual(stopped.original.op);
        expect(entry.seq).toBe(stopped.original.seq);
        expect(entry.applicationStatus)
          .withContext('boot completes the original row')
          .toBe('applied');
        expect(await archives().readLocalRestoreCheckpoint(entry)).toEqual({
          ...stopped.checkpoint,
          completed: { young: true, old: true },
        });
        return withWeeklyDocument((api) =>
          api.sendWeeklyTaskIntent(
            { mode: 'reconcile', intent: stopped.intent },
            'reconcile',
          ),
        );
      });

      expect(retry).toEqual(
        jasmine.objectContaining({
          state: 'accepted',
          ref: jasmine.objectContaining({ opId: stopped.original.op.id }),
        }),
      );
      if (retry.state === 'accepted') {
        expect(extractActionPayload(stopped.original.op.payload)).toEqual(
          jasmine.objectContaining({
            weeklyCommandReceipt: jasmine.objectContaining({
              resultId: retry.ref.resultId,
            }),
          }),
        );
      }
      await harness.as(author, async () => {
        const second = await withWeeklyDocument((api) =>
          submit(api, stopped.intent),
        ).catch((error: unknown) => String(error));
        expect(second).toEqual(
          jasmine.objectContaining({
            state: 'accepted',
            ref: jasmine.objectContaining({ opId: stopped.original.op.id }),
          }),
        );
        if (retry.state === 'accepted') expect(second).toEqual(retry);
        expect((await restoreRows(stopped.before)).map(({ seq }) => seq)).toEqual([
          stopped.original.seq,
        ]);
        expect((await log().getOpById(stopped.original.op.id))?.applicationStatus)
          .withContext('after the ordinary retry')
          .toBe('applied');
      });
    }, 20_000);
  }

  it('replays the original local restore from a preceding snapshot after both archive deletions', async () => {
    const { harness, author, boot, seedSplitTree } = fixture;
    const restored = await harness.as(author, async () => {
      await seedSplitTree(false);
      const before = await log().getLastSeq();
      expect(
        await TestBed.inject(OperationLogSnapshotService).saveCurrentStateAsSnapshot(),
      ).toBeTrue();
      const { intent, accepted } = await withWeeklyDocument(async (api) => {
        const command = await readIntent(api);
        return { intent: command, accepted: await submit(api, command) };
      });
      const original = await originalRestore(before);
      expect(original.op.id).toBe(accepted.ref.opId);
      expect((await archives().readLocalRestoreCheckpoint(original)).completed).toEqual({
        young: true,
        old: true,
      });
      await expectTree('original local restore');
      await expectArchived([], [], 'original local restore');
      return {
        before,
        accepted,
        original,
        intent,
        tree: participantIds.map((id) => active().entities[id]),
      };
    });

    await expectAsync(boot(author)).toBeResolved();
    await harness.as(author, async () => {
      expect((await log().loadStateCache())?.lastAppliedOpSeq).toBe(restored.before);
      await expectTree('boot after both archive deletions');
      expect(participantIds.map((id) => active().entities[id])).toEqual(restored.tree);
      await expectArchived([], [], 'boot after both archive deletions');
      expect(await originalRestore(restored.before)).toEqual(restored.original);
      expect((await archives().readLocalRestoreCheckpoint(restored.original)).opId).toBe(
        restored.accepted.ref.opId,
      );
      await withWeeklyDocument(async (api) => {
        expect(
          await api.sendWeeklyTaskIntent(
            { mode: 'reconcile', intent: restored.intent },
            'reconcile',
          ),
        ).toEqual(restored.accepted);
        const reply = await submit(api, restored.intent).catch((error: unknown) =>
          String(error),
        );
        expect(reply).toEqual(restored.accepted);
      });
      expect(await restoreRows(restored.before)).toEqual([restored.original]);
    });
  }, 20_000);
});
