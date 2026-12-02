import { TestBed } from '@angular/core/testing';
import { ReducerManager, Store } from '@ngrx/store';
import type { WeeklyDraftProbe, WeeklySaveAttempt } from '@super-productivity/plugin-api';
import {
  LAYOUT_FEATURE_NAME,
  layoutReducer,
} from '../core-ui/layout/store/layout.reducer';
import { getProductWeek } from '../features/tasks/weekly-planning/week-calendar';
import { WorkContextType } from '../features/work-context/work-context.model';
import { SINGLETON_KEY, STORE_NAMES } from '../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { OperationLogDownloadService } from '../op-log/sync/operation-log-download.service';
import { RemoteOpsProcessingService } from '../op-log/sync/remote-ops-processing.service';
import {
  type FuzzDevice,
  SyncFuzzHarness,
} from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { allDataWasLoaded } from '../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';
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
  upload,
  writeReason,
} from './weekly-return-reason.fixture.spec';

const reason = 'Waiting for sign-off';
const sampleLifetimeMs = 5 * 60_000;

interface ReasonForm {
  attempt: WeeklySaveAttempt;
  input: () => string;
  draft: () => string | undefined;
}

const reasonForm = (): ReasonForm => {
  let input = reason;
  let draft: string | undefined = reason;
  const probe: WeeklyDraftProbe = (signal, inspected) => {
    if (signal.aborted) return;
    if (draft === undefined) {
      inspected({ kind: 'absent' });
      return;
    }
    if (draft !== input) {
      inspected({ kind: 'different' });
      return;
    }
    inspected({
      kind: 'matched',
      enqueueDelete: () => {
        if (signal.aborted) return false;
        draft = undefined;
        return true;
      },
    });
  };
  const attempt: WeeklySaveAttempt = {
    signal: new AbortController().signal,
    isCurrent: () => input === reason,
    prepare: () => Promise.resolve(probe),
    applySaved: jasmine
      .createSpy<WeeklySaveAttempt['applySaved']>('applySaved')
      .and.callFake(() => {
        input = '';
      }),
  };
  return { attempt, input: () => input, draft: () => draft };
};

const expectRetained = (form: ReasonForm): void => {
  expect(form.input()).toBe(reason);
  expect(form.draft()).toBe(reason);
  expect(form.attempt.applySaved).not.toHaveBeenCalled();
};

describe('ordinary weekly return reason receipts after a clock sample ages', () => {
  let harness: SyncFuzzHarness;
  let author: FuzzDevice;
  let clock: ServerClock;
  let log: OperationLogStoreService;
  let now: number;

  const startDevice = async (name: string): Promise<FuzzDevice> => {
    const device = await harness.addDevice(name);
    await device.db.put(STORE_NAMES.CLIENT_ID, device.clientId, SINGLETON_KEY);
    await harness.restart(device);
    return device;
  };

  const refreshClock = async (device: FuzzDevice): Promise<void> => {
    const sync = TestBed.inject(OperationLogDownloadService);
    const download = await sync.downloadRemoteOps(device.client);
    expect(download.success).toBeTrue();
    expect(download.newOps).toEqual([]);
    expect(clock.nowInterval()).toBeDefined();
  };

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

  beforeEach(async () => {
    harness = await SyncFuzzHarness.create();
    now = beforeBoundary;
    (Date.now as jasmine.Spy<typeof Date.now>).and.callFake(() => now);
    spyOn(performance, 'now').and.callFake(() => now - beforeBoundary);
    author = await startDevice('ReturnReasonClockAuthor');
    clock = TestBed.inject(ServerClock);
    log = TestBed.inject(OperationLogStoreService);
    TestBed.inject(ReducerManager).addReducer(LAYOUT_FEATURE_NAME, layoutReducer);
  });

  afterEach(() => {
    for (const device of harness.devices) device.db.close();
    SyncFuzzHarness.dispose();
  });

  it('keeps the input while proof is unknown and applies the same receipt after a fresh server stamp', async () => {
    await harness.as(author, async () => {
      await addActive();
      await refreshClock(author);
      await withWeeklyDocument(async (api) => {
        const x = await plan(api, 'plan-clock-expiry');
        now = boundary + 1000;
        await refreshClock(author);
        const row = await readRow(api);
        expect(row.source).toBe('active');
        expect(row.state).toBe('backlog');
        expectReturn(row, x);
        const original = readActive();
        const seq = await log.getLastSeq();
        const form = reasonForm();
        const prepare = spyOn(form.attempt, 'prepare').and.callThrough();
        const edit = await writeReason(
          api,
          author,
          row,
          'reason-clock-expiry',
          form.input(),
        );
        await upload(author);
        const saved = await expectSaved(api, edit, harness.server);

        now += sampleLifetimeMs;
        expect(clock.nowInterval()).toBeDefined();
        now += 1;
        expect(clock.nowInterval()).toBeUndefined();
        const provisional = await readRow(api);
        expect(provisional.lifecycleToken).toBe(row.lifecycleToken);
        expect(provisional.lastReturn).toEqual({
          assignmentId: x,
          endUtc: boundary,
          endDate: getProductWeek(boundary - 1).endDate,
          zone: 'Europe/Moscow',
          certainty: 'provisional',
        });
        expectStoredReason(readActive(), original, x, edit.entry.op, reason);
        // A new poll replaces the prior publication, so first recheck the shown one.
        const application = await api.applyWeeklyTaskSave(saved, form.attempt);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(application.state)
          .withContext('applying the displayed receipt')
          .toBe('unknown');
        if (application.state === 'unknown') expect(application.reason).toBe('proof');
        expect(await api.getWeeklyTaskSaveState(edit.ref)).toEqual({
          state: 'unknown',
          sync: 'ok',
        });
        expectRetained(form);

        await refreshClock(author);
        expectReturn(await readRow(api), x, reason);
        const recovered = await expectSaved(api, edit, harness.server);
        expect(recovered).toEqual(saved);
        expect(await api.applyWeeklyTaskSave(recovered, form.attempt)).toEqual({
          state: 'saved',
          draft: 'deleteQueued',
        });
        expect(form.attempt.applySaved).toHaveBeenCalledOnceWith(recovered);
        expect(form.input()).toBe('');
        expect(form.draft()).toBeUndefined();
        expectStoredReason(readActive(), original, x, edit.entry.op, reason);
        expect((await log.getOpsAfterSeq(seq)).map(({ op }) => op.id)).toEqual([
          edit.ref.opId,
        ]);
      });
    });
  }, 15_000);

  it('supersedes the receipt for X when an ordinary plan has returned as Y', async () => {
    await harness.as(author, async () => {
      await addActive();
      await refreshClock(author);
      await withWeeklyDocument(async (api) => {
        const x = await plan(api, 'plan-replaced-x');
        now = boundary + 1000;
        await refreshClock(author);
        const row = await readRow(api);
        expectReturn(row, x);
        const form = reasonForm();
        const edit = await writeReason(
          api,
          author,
          row,
          'reason-replaced-x',
          form.input(),
        );
        await upload(author);
        const saved = await expectSaved(api, edit, harness.server);

        const y = await plan(api, 'plan-replacement-y');
        expect(y).not.toBe(x);
        const nextBoundary = getProductWeek(now).endUtc;
        now = nextBoundary + 1000;
        await refreshClock(author);
        expectReturn(await readRow(api), y, undefined, nextBoundary);
        expect(await api.applyWeeklyTaskSave(saved, form.attempt)).toEqual({
          state: 'superseded',
        });
        expect(await api.getWeeklyTaskSaveState(edit.ref)).toEqual({
          state: 'superseded',
          sync: 'ok',
        });
        expectRetained(form);
      });
    });
  }, 15_000);

  it('supersedes the receipt for X when the pre-boundary completion arrives', async () => {
    const closer = await startDevice('ReturnReasonClockCloser');
    const x = await harness.as(author, async () => {
      await addActive();
      await refreshClock(author);
      return withWeeklyDocument((api) => plan(api, 'plan-before-completion'));
    });
    expect(await harness.sync(author)).toBeTrue();
    expect(await harness.sync(closer)).toBeTrue();
    const close = await harness.as(closer, async () =>
      withWeeklyDocument(async (api) => {
        TestBed.inject(Store).dispatch(allDataWasLoaded());
        const row = await readRow(api);
        expect(row.state).toBe('planned');
        const ref = requireAccepted(
          await submit(api, row, 'complete-x', { kind: 'close' }),
        );
        const entry = await log.getOpById(ref.opId);
        if (!entry) throw new Error('Expected the captured completion in OPS');
        return entry.op;
      }),
    );

    await harness.as(author, async () => {
      now = boundary + 1000;
      await refreshClock(author);
      await withWeeklyDocument(async (api) => {
        const row = await readRow(api);
        expectReturn(row, x);
        const form = reasonForm();
        const edit = await writeReason(
          api,
          author,
          row,
          'reason-completed-x',
          form.input(),
        );
        await upload(author);
        const saved = await expectSaved(api, edit, harness.server);

        await TestBed.inject(RemoteOpsProcessingService).processRemoteOps([close]);
        const closed = await readRow(api);
        expect(closed.state).toBe('closed');
        expectReturn(closed, previous.assignmentId, earlierNote.reason, previous.endUtc);
        expect(await api.applyWeeklyTaskSave(saved, form.attempt)).toEqual({
          state: 'superseded',
        });
        expect(await api.getWeeklyTaskSaveState(edit.ref)).toEqual({
          state: 'superseded',
          sync: 'ok',
        });
        expectRetained(form);
      });
    });
  }, 15_000);

  it('keeps a saved receipt when the original return is already stored as lastReturn', async () => {
    await harness.as(author, async () => {
      await addActive();
      await refreshClock(author);
      await withWeeklyDocument(async (api) => {
        const row = await readRow(api);
        expectReturn(row, previous.assignmentId, earlierNote.reason, previous.endUtc);
        const form = reasonForm();
        const edit = await writeReason(
          api,
          author,
          row,
          'reason-stored-return',
          form.input(),
        );
        await upload(author);
        const saved = await expectSaved(api, edit, harness.server);

        now += sampleLifetimeMs + 1;
        expect(clock.nowInterval()).toBeUndefined();
        expectReturn(await readRow(api), previous.assignmentId, reason, previous.endUtc);
        const stillSaved = await expectSaved(api, edit, harness.server);
        expect(stillSaved).toEqual(saved);
        expect(await api.applyWeeklyTaskSave(stillSaved, form.attempt)).toEqual({
          state: 'saved',
          draft: 'deleteQueued',
        });
        expect(form.attempt.applySaved).toHaveBeenCalledOnceWith(stillSaved);
        expect(form.input()).toBe('');
        expect(form.draft()).toBeUndefined();
      });
    });
  }, 15_000);
});
