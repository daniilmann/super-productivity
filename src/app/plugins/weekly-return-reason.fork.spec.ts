import { TestBed } from '@angular/core/testing';
import { ReducerManager, Store } from '@ngrx/store';
import { ArchiveDbAdapter } from '../core/persistence/archive-db-adapter.service';
import {
  LAYOUT_FEATURE_NAME,
  layoutReducer,
} from '../core-ui/layout/store/layout.reducer';
import { ArchiveService } from '../features/archive/archive.service';
import { TaskArchiveService } from '../features/archive/task-archive.service';
import { selectProjectFeatureState } from '../features/project/store/project.selectors';
import { selectTaskEntities } from '../features/tasks/store/task.selectors';
import { getProductWeek } from '../features/tasks/weekly-planning/week-calendar';
import { WorkContextType } from '../features/work-context/work-context.model';
import { OperationApplierService } from '../op-log/apply/operation-applier.service';
import { SINGLETON_KEY, STORE_NAMES } from '../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { OperationWriteFlushService } from '../op-log/sync/operation-write-flush.service';
import { RemoteOpsProcessingService } from '../op-log/sync/remote-ops-processing.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { allDataWasLoaded } from '../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';
import type { RootState } from '../root-store/root-state';
import { ServerClock } from './save-confirmation/server-clock';
import { withWeeklyDocument } from './weekly-archive-reopen-document.fixture.spec';

import {
  beforeBoundary,
  boundary,
  earlierNote,
  expectReturn,
  expectSaved,
  expectStoredReason,
  plan,
  previous,
  readActive,
  readRow,
  requireAccepted,
  submit,
  task,
  taskId,
  upload,
  writeReason,
} from './weekly-return-reason.fixture.spec';

describe('ordinary reason edits for a confirmed weekly return', () => {
  let harness: SyncFuzzHarness;
  let author: FuzzDevice;
  let log: OperationLogStoreService;
  let now: number;

  const startDevice = async (name: string): Promise<FuzzDevice> => {
    const device = await harness.addDevice(name);
    await device.db.put(STORE_NAMES.CLIENT_ID, device.clientId, SINGLETON_KEY);
    await harness.restart(device);
    return device;
  };

  beforeEach(async () => {
    harness = await SyncFuzzHarness.create();
    now = beforeBoundary;
    (Date.now as jasmine.Spy<typeof Date.now>).and.callFake(() => now);
    spyOn(TestBed.inject(ServerClock), 'nowInterval').and.callFake(() => ({
      lowerUtc: now,
      upperUtc: now,
    }));
    author = await startDevice('ReturnReasonAuthor');
    log = TestBed.inject(OperationLogStoreService);
    TestBed.inject(ReducerManager).addReducer(LAYOUT_FEATURE_NAME, layoutReducer);
  });

  afterEach(() => {
    for (const device of harness.devices) device.db.close();
    SyncFuzzHarness.dispose();
  });

  const addActive = async (): Promise<void> => {
    TestBed.inject(Store).dispatch(allDataWasLoaded());
    await harness.dispatch(
      TaskSharedActions.addTask({
        task: structuredClone(task),
        workContextType: WorkContextType.PROJECT,
        workContextId: task.projectId,
        isAddToBacklog: false,
        isAddToBottom: false,
      }),
    );
  };

  it('records each active edit in one TASK update and keeps the original return on cold replay', async () => {
    const projects = TestBed.inject<Store<RootState>>(Store).selectSignal(
      selectProjectFeatureState,
    );
    const result = await harness.as(author, async () => {
      await addActive();
      return withWeeklyDocument(async (api) => {
        const assignmentId = await plan(api, 'plan-active');
        now = boundary;
        const row = await readRow(api);
        expect(row.source).toBe('active');
        expect(row.state).toBe('backlog');
        expectReturn(row, assignmentId);
        const before = readActive();
        const placement = projects();
        const first = await writeReason(
          api,
          author,
          row,
          'active-first',
          'Awaiting sign-off',
        );
        expectStoredReason(
          readActive(),
          before,
          assignmentId,
          first.entry.op,
          'Awaiting sign-off',
        );
        await upload(author);
        await expectSaved(api, first, harness.server);

        const secondRow = await readRow(api);
        expect(secondRow.lifecycleToken).toBe(row.lifecycleToken);
        const reason = 'Sign-off moved to Tuesday';
        const second = await writeReason(api, author, secondRow, 'active-second', reason);
        expectStoredReason(readActive(), before, assignmentId, second.entry.op, reason);
        expect(second.ref.opId).not.toBe(first.ref.opId);
        expect(projects()).toEqual(placement);
        await upload(author);
        await expectSaved(api, second, harness.server);
        return { before, placement, second, assignmentId, reason };
      });
    });

    await harness.restart(author);
    await harness.as(author, async () =>
      withWeeklyDocument(async (api) => {
        const { before, placement, second, assignmentId, reason } = result;
        expectReturn(await readRow(api), assignmentId, reason);
        expectStoredReason(readActive(), before, assignmentId, second.entry.op, reason);
        expect(projects()).toEqual(placement);
        await expectSaved(api, second, harness.server);
      }),
    );
  }, 15_000);

  for (const duplicate of [false, true]) {
    it(`persists reasons for a natively archived task (${duplicate ? 'young and old' : 'young only'})`, async () => {
      const archives = TestBed.inject(ArchiveDbAdapter);
      const result = await harness.as(author, async () => {
        await addActive();
        const assignmentId = await withWeeklyDocument(async (api) => {
          const id = await plan(api, 'plan-archive');
          now = boundary;
          requireAccepted(
            await submit(api, await readRow(api), 'close-archive', { kind: 'close' }),
          );
          return id;
        });
        const archived = { ...readActive(), subTasks: [] };
        await TestBed.inject(ArchiveService).moveTasksToArchiveAndFlushArchiveIfDue([
          archived,
        ]);
        await harness.dispatch(TaskSharedActions.moveToArchive({ tasks: [archived] }));
        const young = await archives.loadArchiveYoung();
        const old = await archives.loadArchiveOld();
        const before = young?.task.entities[taskId];
        if (!young || !old || !before)
          throw new Error('Expected the natively archived task');
        if (duplicate)
          await archives.saveArchiveOld({ ...old, task: structuredClone(young.task) });

        return withWeeklyDocument(async (api) => {
          const row = await readRow(api);
          expect(row.source).toBe('archive');
          expect(row.state).toBe('closed');
          expectReturn(row, assignmentId);
          const first = await writeReason(
            api,
            author,
            row,
            'archive-first',
            'First archive reason',
          );
          await upload(author);
          await expectSaved(api, first, harness.server);
          const reason = 'Updated archive reason';
          const second = await writeReason(
            api,
            author,
            await readRow(api),
            'archive-second',
            reason,
          );
          expect(second.ref.opId).not.toBe(first.ref.opId);
          expectReturn(await readRow(api), assignmentId, reason);
          const parts = [
            await archives.loadArchiveYoung(),
            await archives.loadArchiveOld(),
          ];
          const notes = parts.map(
            (part) => part?.task.entities[taskId]?.weeklyReturnNotes,
          );
          expect(notes[0]?.[assignmentId]?.revision).toEqual(
            jasmine.objectContaining({
              clientId: second.entry.op.clientId,
              opId: second.entry.op.id,
            }),
          );
          expect(notes[1]).toEqual(duplicate ? notes[0] : undefined);
          const applier = TestBed.inject(OperationApplierService);
          for (const { op } of [second.entry, first.entry, second.entry]) {
            expect((await applier.applyOperations([op])).failedOp).toBeUndefined();
          }
          // Exercise the existing archive writer after applying the weekly operation.
          const title = 'Reviewed report';
          await TestBed.inject(TaskArchiveService).updateTask(taskId, { title });
          await TestBed.inject(OperationWriteFlushService).flushPendingWrites();
          const reread = await archives.loadArchiveYoung();
          const other = await archives.loadArchiveOld();
          expect(reread?.task.ids).toEqual([taskId]);
          expect(other?.task.ids).toEqual(duplicate ? [taskId] : []);
          const current = reread?.task.entities[taskId];
          if (!current) throw new Error('Expected the updated archive entry');
          expectStoredReason(
            current,
            { ...before, title },
            assignmentId,
            second.entry.op,
            reason,
          );
          if (duplicate) {
            const copy = other?.task.entities[taskId];
            expect(copy?.weeklyReturnNotes).toEqual(current.weeklyReturnNotes);
          }
          expect(
            TestBed.inject(Store).selectSignal(selectTaskEntities)()[taskId],
          ).toBeUndefined();
          expectReturn(await readRow(api), assignmentId, reason);
          await upload(author);
          await expectSaved(api, second, harness.server);
          return { assignmentId, reason };
        });
      });

      await harness.restart(author);
      await harness.as(author, async () =>
        withWeeklyDocument(async (api) => {
          const row = await readRow(api);
          expect(row.source).toBe('archive');
          expect(row.state).toBe('closed');
          expectReturn(row, result.assignmentId, result.reason);
        }),
      );
    }, 15_000);
  }

  it('refuses the shown X when the next confirmed return Y is already visible', async () => {
    await harness.as(author, async () => {
      await addActive();
      await withWeeklyDocument(async (api) => {
        const x = await plan(api, 'plan-x');
        now = boundary;
        const rowX = await readRow(api);
        expectReturn(rowX, x);
        const y = await plan(api, 'plan-y');
        expect(y).not.toBe(x);
        const nextBoundary = getProductWeek(now).endUtc;
        now = nextBoundary;
        expectReturn(await readRow(api), y, undefined, nextBoundary);
        const before = readActive();
        const seq = await log.getLastSeq();
        await expectAsync(
          submit(api, rowX, 'stale-reason', {
            kind: 'setReturnReason',
            assignmentId: x,
            reason: 'Reason for X only',
          }),
        ).toBeRejectedWith(jasmine.objectContaining({ message: 'staleTask' }));
        expect(await log.getOpsAfterSeq(seq)).toEqual([]);
        expect(readActive()).toEqual(before);
        expectReturn(await readRow(api), y, undefined, nextBoundary);
      });
    });
  }, 15_000);

  it('keeps the previous return and invalidates the exact receipt when late replay disproves X', async () => {
    const closer = await startDevice('ReturnReasonCloser');
    const x = await harness.as(author, async () => {
      await addActive();
      return withWeeklyDocument((api) => plan(api, 'plan-disputed-x'));
    });
    expect(await harness.sync(author)).toBeTrue();
    expect(await harness.sync(closer)).toBeTrue();
    const close = await harness.as(closer, async () =>
      withWeeklyDocument(async (api) => {
        TestBed.inject(Store).dispatch(allDataWasLoaded());
        const row = await readRow(api);
        expect(row.state).toBe('planned');
        const ref = requireAccepted(
          await submit(api, row, 'close-before-boundary', { kind: 'close' }),
        );
        const entry = await log.getOpById(ref.opId);
        if (!entry) throw new Error('Expected the captured close in OPS');
        return entry.op;
      }),
    );

    now = boundary;
    const recorded = await harness.as(author, async () =>
      withWeeklyDocument(async (api) => {
        const row = await readRow(api);
        expectReturn(row, x);
        const edit = await writeReason(
          api,
          author,
          row,
          'reason-disputed-x',
          'Only for X',
        );
        await upload(author);
        await expectSaved(api, edit, harness.server);
        const proof = await log.readWeeklyExactUpload(edit.ref.opId);
        await TestBed.inject(RemoteOpsProcessingService).processRemoteOps([close]);
        expect(await log.readWeeklyExactUpload(edit.ref.opId)).toEqual(proof);
        const current = await readRow(api);
        expect(current.state).toBe('closed');
        expectReturn(current, previous.assignmentId, earlierNote.reason, previous.endUtc);
        expect((await api.getWeeklyTaskSaveState(edit.ref)).state).not.toBe('saved');
        return edit;
      }),
    );

    await harness.as(closer, async () =>
      withWeeklyDocument(async (api) => {
        await TestBed.inject(RemoteOpsProcessingService).processRemoteOps([
          recorded.entry.op,
        ]);
        const row = await readRow(api);
        expect(row.state).toBe('closed');
        expectReturn(row, previous.assignmentId, earlierNote.reason, previous.endUtc);
      }),
    );
    await harness.restart(author);
    await harness.as(author, async () =>
      withWeeklyDocument(async (api) => {
        const row = await readRow(api);
        expect(row.state).toBe('closed');
        expectReturn(row, previous.assignmentId, earlierNote.reason, previous.endUtc);
        expect((await api.getWeeklyTaskSaveState(recorded.ref)).state).not.toBe('saved');
      }),
    );
  }, 15_000);

  it('keeps the dated return without text and the ordinary plan, removal and cancellation behavior', async () => {
    await harness.as(author, async () => {
      await addActive();
      await withWeeklyDocument(async (api) => {
        const x = await plan(api, 'plan-controls-x');
        expect((await readRow(api)).state).toBe('planned');
        now = boundary;
        const returned = await readRow(api);
        expectReturn(returned, x);
        const seq = await log.getLastSeq();
        await expectAsync(
          submit(api, returned, 'blank-reason', {
            kind: 'setReturnReason',
            assignmentId: x,
            reason: '  ',
          }),
        ).toBeRejectedWith(jasmine.objectContaining({ message: 'invalidInput' }));
        expect(await log.getOpsAfterSeq(seq)).toEqual([]);
        expectReturn(await readRow(api), x);

        await plan(api, 'plan-controls-y');
        const planned = await readRow(api);
        expect(planned.state).toBe('planned');
        expectReturn(planned, x);
        requireAccepted(
          await submit(api, planned, 'unplan-controls', {
            kind: 'unplan',
            reason: 'Manual removal',
          }),
        );
        const removed = await readRow(api);
        expect(removed.state).toBe('backlog');
        expect(removed.lastAdjustment?.reason).toBe('Manual removal');
        expectReturn(removed, x);
        requireAccepted(
          await submit(api, removed, 'cancel-controls', {
            kind: 'cancel',
            reason: 'No longer needed',
          }),
        );
        const cancelled = await readRow(api);
        expect(cancelled.state).toBe('cancelled');
        expect(cancelled.cancellation?.reason).toBe('No longer needed');
        expect(cancelled.lastAdjustment).toEqual(removed.lastAdjustment);
        expectReturn(cancelled, x);
        expect(readActive().weeklyReturnNotes).toEqual(task.weeklyReturnNotes);
      });
    });
  }, 15_000);
});
