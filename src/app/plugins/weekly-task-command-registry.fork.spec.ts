import { createEnvironmentInjector, EnvironmentInjector, type Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Store, type Action } from '@ngrx/store';
import type { WeeklyTaskOverviewWeek } from '@super-productivity/plugin-api';
import { INBOX_PROJECT } from '../features/project/project.const';
import { DEFAULT_TASK } from '../features/tasks/task.model';
import { WeeklyTaskService } from '../features/tasks/weekly-planning/weekly-task.service';
import { WEEKLY_TASK_WRITE_ENABLED } from '../features/tasks/weekly-planning/weekly-task-write-gate';
import { WorkContextType } from '../features/work-context/work-context.model';
import { ActionType, extractActionPayload, OpType } from '../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { SyncFuzzHarness } from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { allDataWasLoaded } from '../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';
import { ServerClock } from './save-confirmation/server-clock';
import { WeeklyTaskCommandRegistry } from './weekly-task-command-registry';

// The plan slice of the intent contract used by this test.
type WeeklyIntentRequest = {
  mode: 'submit' | 'reconcile';
  intent: {
    version: 1;
    kind: 'plan';
    taskId: string;
    requestId: string;
    expectedToken: string;
    week: WeeklyTaskOverviewWeek;
  };
};
type AcceptedRef = { state: 'accepted'; ref: { opId: string; resultId: string } };
type WeeklyIntentReply = AcceptedRef | { state: 'unknown' };
type WeeklyEnqueue = (run: () => Promise<AcceptedRef>) => Promise<AcceptedRef>;

interface WeeklyCommandRegistryPort {
  run(
    pluginId: string,
    request: WeeklyIntentRequest,
    enqueue: WeeklyEnqueue,
    isCurrent: () => boolean,
  ): Promise<WeeklyIntentReply>;
}

describe('weekly task command registry', () => {
  it('joins a queued plan and recovers its accepted reference without writing again', async () => {
    const harness = await SyncFuzzHarness.create();
    const source = await harness.addDevice('Source');
    const registryType = WeeklyTaskCommandRegistry as Type<WeeklyCommandRegistryPort>;
    const createScope = (): EnvironmentInjector =>
      createEnvironmentInjector(
        [
          registryType,
          WeeklyTaskService,
          { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: true },
        ],
        TestBed.inject(EnvironmentInjector),
      );
    let scope: EnvironmentInjector | undefined;
    const pluginId = 'sp-telos';
    const isCurrent = (): boolean => true;
    const taskId = 'weekly-task';

    try {
      await source.db.put(STORE_NAMES.CLIENT_ID, source.clientId, SINGLETON_KEY);
      const nowUtc = Date.parse('2026-12-30T12:00:00Z');
      spyOn(TestBed.inject(ServerClock), 'nowInterval').and.returnValue({
        lowerUtc: nowUtc,
        upperUtc: nowUtc,
      });
      await harness.as(source, async () => {
        TestBed.inject(Store).dispatch(allDataWasLoaded());
        await harness.dispatch(
          TaskSharedActions.addTask({
            task: { ...DEFAULT_TASK, id: taskId, projectId: INBOX_PROJECT.id },
            workContextType: WorkContextType.PROJECT,
            workContextId: INBOX_PROJECT.id,
            isAddToBacklog: false,
            isAddToBottom: false,
          }),
        );
      });
      await harness.restart(source);

      const store: { dispatch(action: Action): void } = TestBed.inject(Store);
      const dispatch = spyOn(store, 'dispatch').and.callThrough();
      const taskUpdates = (): Action[] =>
        dispatch.calls
          .allArgs()
          .map(([action]) => action)
          .filter(({ type }) => type === TaskSharedActions.updateTask.type);
      const log = TestBed.inject(OperationLogStoreService);
      const initialScope = createScope();
      scope = initialScope;
      const registry = initialScope.get(registryType);
      const acceptedPlan = await harness.as(source, async () => {
        store.dispatch(allDataWasLoaded());
        const before = await log.getLastSeq();
        const { week, rows } = await initialScope.get(WeeklyTaskService).readOverview();
        const row = rows.find((candidate) => candidate.taskId === taskId);
        if (!row) throw new Error('Expected the active task in the weekly overview');

        const intent: WeeklyIntentRequest['intent'] = {
          version: 1,
          kind: 'plan',
          taskId,
          requestId: 'plan',
          expectedToken: row.lifecycleToken,
          week,
        };
        const submitRequest: WeeklyIntentRequest = { mode: 'submit', intent };
        const reconcileRequest: WeeklyIntentRequest = {
          mode: 'reconcile',
          intent: { ...intent, week: { ...week } },
        };
        let releaseQueue!: () => void;
        let tail = new Promise<void>((resolve) => (releaseQueue = resolve));
        let notifyQueued!: () => void;
        const queued = new Promise<void>((resolve) => (notifyQueued = resolve));
        const enqueue = jasmine
          .createSpy<WeeklyEnqueue>('enqueue')
          .and.callFake((run) => {
            const entry = tail.then(run);
            tail = entry.then(
              () => undefined,
              () => undefined,
            );
            notifyQueued();
            return entry;
          });

        const submit = registry.run(pluginId, submitRequest, enqueue, isCurrent);
        let reconcile: Promise<WeeklyIntentReply>;
        try {
          await Promise.race([
            queued,
            submit.then(() => {
              throw new Error('Submit completed before entering the occupied queue');
            }),
          ]);
          reconcile = registry.run(pluginId, reconcileRequest, enqueue, isCurrent);
          let reconcileSettled = false;
          const onReconcileSettled = (): void => {
            reconcileSettled = true;
          };
          void reconcile.then(onReconcileSettled, onReconcileSettled);
          expect(await log.getOpsAfterSeq(before)).toEqual([]);
          expect(taskUpdates()).toEqual([]);
          expect(reconcileSettled).toBeFalse();
          expect(enqueue).toHaveBeenCalledTimes(1);
        } finally {
          releaseQueue();
        }

        const [accepted, joined] = await Promise.all([submit, reconcile]);
        if (accepted.state !== 'accepted')
          throw new Error('Expected the plan to be accepted');
        expect(accepted.ref.resultId).toEqual(jasmine.any(String));
        expect(accepted.ref.resultId).toBeTruthy();
        expect(joined).toEqual(accepted);
        expect(await registry.run(pluginId, submitRequest, enqueue, isCurrent)).toEqual(
          accepted,
        );
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(taskUpdates()).toHaveSize(1);

        const entry = await log.getOpById(accepted.ref.opId);
        if (!entry) throw new Error('Expected the accepted opId to exist in OPS');
        expect(entry.op).toEqual(
          jasmine.objectContaining({
            id: accepted.ref.opId,
            actionType: ActionType.TASK_SHARED_UPDATE,
            opType: OpType.Update,
            entityId: taskId,
          }),
        );
        expect(extractActionPayload(entry.op.payload)['weeklyOutcome']).toEqual(
          jasmine.objectContaining({ kind: 'plan', requestId: intent.requestId }),
        );
        expect(await log.getOpsAfterSeq(before)).toEqual([entry]);
        return { before, accepted, reconcileRequest, enqueue };
      });

      initialScope.destroy();
      scope = undefined;
      await harness.restart(source);
      scope = createScope();
      const restarted = scope.get(registryType);
      expect(restarted).not.toBe(registry);
      await harness.as(source, async () => {
        store.dispatch(allDataWasLoaded());
        expect(
          await restarted.run(
            pluginId,
            acceptedPlan.reconcileRequest,
            acceptedPlan.enqueue,
            isCurrent,
          ),
        ).toEqual(acceptedPlan.accepted);
        expect(acceptedPlan.enqueue).toHaveBeenCalledTimes(1);
        expect(taskUpdates()).toHaveSize(1);
        expect(
          (await log.getOpsAfterSeq(acceptedPlan.before)).map(({ op }) => op.id),
        ).toEqual([acceptedPlan.accepted.ref.opId]);
      });
    } finally {
      scope?.destroy();
      source.db.close();
      SyncFuzzHarness.dispose();
    }
  }, 15_000);
});
