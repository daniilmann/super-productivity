import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import type {
  AcceptedRef,
  WeeklyDraftProbe,
  WeeklySaveApplication,
  WeeklySaveAttempt,
  WeeklySaveCandidate,
} from '@super-productivity/plugin-api';
import { of } from 'rxjs';
import { INBOX_PROJECT } from '../../features/project/project.const';
import { DEFAULT_TASK } from '../../features/tasks/task.model';
import { readWeeklyActiveOutcome } from '../../features/tasks/weekly-planning/weekly-active-outcome';
import { readWeeklyCommandReceipt } from '../../features/tasks/weekly-planning/weekly-command-receipt';
import { WeeklyTaskService } from '../../features/tasks/weekly-planning/weekly-task.service';
import { WEEKLY_TASK_WRITE_ENABLED } from '../../features/tasks/weekly-planning/weekly-task-write-gate';
import { WorkContextType } from '../../features/work-context/work-context.model';
import { SyncWrapperService } from '../../imex/sync/sync-wrapper.service';
import { LOCK_NAMES } from '../../op-log/core/operation-log.const';
import { extractActionPayload } from '../../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../../op-log/persistence/operation-log-store.service';
import { fingerprintWeeklyActiveOutcome } from '../../op-log/persistence/weekly-exact-upload';
import type { SyncStatusChangePayload } from '../../op-log/sync-providers/provider-manager.service';
import { OperationLogUploadService } from '../../op-log/sync/operation-log-upload.service';
import { OperationWriteFlushService } from '../../op-log/sync/operation-write-flush.service';
import { SyncFuzzHarness } from '../../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { allDataWasLoaded } from '../../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../../root-store/meta/task-shared.actions';
import { IS_ONLINE$ } from '../../util/is-online.token';
import { WeeklyTaskCommandRegistry } from '../weekly-task-command-registry';
import { ServerClock } from './server-clock';
import { WeeklyTaskSaveState } from './weekly-task-save-state';

interface WeeklyTaskSaveStateApplication {
  apply(
    ref: AcceptedRef['ref'],
    candidate: WeeklySaveCandidate,
    attempt: WeeklySaveAttempt,
    isCurrent: () => boolean,
  ): Promise<WeeklySaveApplication>;
}

describe('weekly plan acknowledgement and draft save confirmation', () => {
  it('applies the exact acknowledgement of an accepted plan with or without a matching draft', async () => {
    const harness = await SyncFuzzHarness.create();
    const source = await harness.addDevice('WeeklySaveState');
    const scope = createEnvironmentInjector(
      [
        WeeklyTaskService,
        WeeklyTaskCommandRegistry,
        WeeklyTaskSaveState,
        { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: true },
        { provide: IS_ONLINE$, useValue: of(true) },
        {
          provide: SyncWrapperService,
          useValue: { syncState$: of<SyncStatusChangePayload>('IN_SYNC') },
        },
      ],
      TestBed.inject(EnvironmentInjector),
    );

    try {
      const taskId = 'weekly-save-state-task';
      const store = TestBed.inject(Store);
      const log = TestBed.inject(OperationLogStoreService);
      const uploader = TestBed.inject(OperationLogUploadService);
      spyOn(TestBed.inject(ServerClock), 'nowInterval').and.callFake(() => {
        const now = Date.now();
        return { lowerUtc: now, upperUtc: now };
      });
      await source.db.put(STORE_NAMES.CLIENT_ID, source.clientId, SINGLETON_KEY);
      await harness.as(source, async () => {
        store.dispatch(allDataWasLoaded());
        await harness.dispatch(
          TaskSharedActions.addTask({
            task: { ...DEFAULT_TASK, id: taskId, projectId: INBOX_PROJECT.id },
            workContextType: WorkContextType.PROJECT,
            workContextId: INBOX_PROJECT.id,
            isAddToBacklog: false,
            isAddToBottom: false,
          }),
        );
        await uploader.uploadPendingOps(source.client);
      });
      await harness.restart(source);

      await harness.as(source, async () => {
        store.dispatch(allDataWasLoaded());
        const { week, rows } = await scope.get(WeeklyTaskService).readOverview();
        const row = rows.find((candidate) => candidate.taskId === taskId);
        if (!row) throw new Error('Expected the task in the weekly overview');

        const beforePlan = await log.getLastSeq();
        const isCurrent = (): boolean => true;
        const accepted = await scope.get(WeeklyTaskCommandRegistry).run(
          'sp-telos',
          {
            mode: 'submit',
            intent: {
              version: 1,
              kind: 'plan',
              taskId,
              requestId: 'plan',
              expectedToken: row.lifecycleToken,
              week,
            },
          },
          (run) => run(),
          isCurrent,
        );
        if (accepted.state !== 'accepted') throw new Error('Expected an accepted plan');
        const { ref } = accepted;
        const entry = await log.getOpById(ref.opId);
        if (!entry) throw new Error('Expected the accepted operation in OPS');
        expect(entry.op.entityId).toBe(taskId);
        expect(entry.syncedAt).toBeUndefined();
        const payload = extractActionPayload(entry.op.payload);
        const outcome = readWeeklyActiveOutcome(payload['weeklyOutcome']);
        const receipt = readWeeklyCommandReceipt(payload['weeklyCommandReceipt']);
        if (!receipt) throw new Error('Expected the command receipt in OPS');
        expect(outcome.kind).toBe('plan');
        expect(receipt.resultId).toBe(ref.resultId);
        const saveState = scope.get(WeeklyTaskSaveState);
        expect<unknown>(await saveState.read(ref, isCurrent)).toEqual({
          state: 'pending',
          sync: 'ok',
        });

        harness.tick();
        const send = spyOn(source.client, 'uploadOps').and.callThrough();
        const uploadStartedAt = Date.now();
        const upload = await uploader.uploadPendingOps(source.client);
        const uploadFinishedAt = Date.now();
        expect(upload.uploadedCount).toBe(1);
        expect(upload.rejectedCount).toBe(0);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.calls.mostRecent().args[0]).toEqual([
          jasmine.objectContaining({ id: ref.opId, payload: entry.op.payload }),
        ]);
        const proof = await log.readWeeklyExactUpload(ref.opId);
        if (!proof) throw new Error('Expected exact upload proof in OPS');
        expect(proof).toEqual({
          opId: ref.opId,
          clientId: source.clientId,
          seq: entry.seq,
          outcomeSha256: await fingerprintWeeklyActiveOutcome(outcome, receipt),
          confirmedAt: jasmine.any(Number),
        });
        expect(proof.confirmedAt).toBeGreaterThanOrEqual(uploadStartedAt);
        expect(proof.confirmedAt).toBeLessThanOrEqual(uploadFinishedAt);
        const readSaved = async (): Promise<WeeklySaveCandidate> => {
          const result = await saveState.read(ref, isCurrent);
          if (result.state !== 'saved') {
            throw new Error(
              `Expected the acknowledged plan to be saved, got ${result.state}`,
            );
          }
          return result;
        };
        const savedWithoutDraft = await readSaved();
        expect(savedWithoutDraft).toEqual({
          state: 'saved',
          sync: 'ok',
          resultId: ref.resultId,
          savedAt: proof.confirmedAt,
        });

        const application: WeeklyTaskSaveStateApplication = saveState;
        let checkedCurrentOnThisStack = false;
        const isFormCurrent = (): boolean => {
          checkedCurrentOnThisStack = true;
          queueMicrotask(() => {
            checkedCurrentOnThisStack = false;
          });
          return true;
        };
        let locksAtApply: Promise<LockManagerSnapshot> | undefined;
        const applyWithoutDraft = jasmine
          .createSpy<WeeklySaveAttempt['applySaved']>('applySaved without draft')
          .and.callFake(() => {
            expect(checkedCurrentOnThisStack).toBeTrue();
            locksAtApply = navigator.locks.query();
            return undefined;
          });
        const prepareWithoutDraft = jasmine
          .createSpy<WeeklySaveAttempt['prepare']>('prepare without draft')
          .and.resolveTo(null);
        expect(
          await application.apply(
            ref,
            savedWithoutDraft,
            {
              signal: new AbortController().signal,
              isCurrent: isFormCurrent,
              prepare: prepareWithoutDraft,
              applySaved: applyWithoutDraft,
            },
            isCurrent,
          ),
        ).toEqual({ state: 'saved', draft: 'absent' });
        expect(prepareWithoutDraft).toHaveBeenCalledTimes(1);
        expect(applyWithoutDraft).toHaveBeenCalledOnceWith(savedWithoutDraft);
        expect((await locksAtApply)?.held?.map(({ name }) => name)).toEqual(
          jasmine.arrayContaining([LOCK_NAMES.OPERATION_LOG, LOCK_NAMES.TASK_ARCHIVE]),
        );

        const savedWithDraft = await readSaved();
        const enqueueDelete = jasmine
          .createSpy<() => boolean>('enqueueDelete')
          .and.returnValue(true);
        const applyWithDraft = jasmine
          .createSpy<WeeklySaveAttempt['applySaved']>('applySaved with draft')
          .and.returnValue(undefined);
        const probe: WeeklyDraftProbe = (_signal, inspected) => {
          inspected({ kind: 'matched', enqueueDelete });
          expect(enqueueDelete).toHaveBeenCalledTimes(1);
          expect(applyWithDraft).toHaveBeenCalledOnceWith(savedWithDraft);
          expect(enqueueDelete).toHaveBeenCalledBefore(applyWithDraft);
          return undefined;
        };
        expect(
          await application.apply(
            ref,
            savedWithDraft,
            {
              signal: new AbortController().signal,
              isCurrent,
              prepare: () => Promise.resolve(probe),
              applySaved: applyWithDraft,
            },
            isCurrent,
          ),
        ).toEqual({ state: 'saved', draft: 'deleteQueued' });
        expect(enqueueDelete).toHaveBeenCalledTimes(1);
        expect(applyWithDraft).toHaveBeenCalledOnceWith(savedWithDraft);

        await TestBed.inject(OperationWriteFlushService).flushPendingWrites();
        expect((await log.getOpsAfterSeq(beforePlan)).map(({ op }) => op.id)).toEqual([
          ref.opId,
        ]);
      });
    } finally {
      scope.destroy();
      source.db.close();
      SyncFuzzHarness.dispose();
    }
  }, 15_000);
});
