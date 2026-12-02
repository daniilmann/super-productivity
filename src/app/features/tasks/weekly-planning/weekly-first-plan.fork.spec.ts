import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { ActionType } from '../../../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../../../op-log/persistence/db-keys.const';
import { OperationLogHydratorService } from '../../../op-log/persistence/operation-log-hydrator.service';
import { OperationLogStoreService } from '../../../op-log/persistence/operation-log-store.service';
import { TabSeqFrontierService } from '../../../op-log/persistence/tab-seq-frontier.service';
import { WeeklyOpsFreshness } from '../../../op-log/persistence/weekly-ops-freshness.service';
import { SyncFuzzHarness } from '../../../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { allDataWasLoaded } from '../../../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import { INBOX_PROJECT } from '../../project/project.const';
import { WorkContextType } from '../../work-context/work-context.model';
import { DEFAULT_TASK } from '../task.model';
import { WeeklyTaskService } from './weekly-task.service';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';

describe('weekly planning in a new profile', () => {
  it('plans the first locally added task in the session that hydrated an empty log', async () => {
    const harness = await SyncFuzzHarness.create();
    const device = await harness.addDevice('FirstWeeklyPlan');
    const injector = createEnvironmentInjector(
      [WeeklyTaskService, { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: true }],
      TestBed.inject(EnvironmentInjector),
    );

    try {
      await device.db.put(STORE_NAMES.CLIENT_ID, device.clientId, SINGLETON_KEY);
      const nowUtc = Date.parse('2026-12-30T12:00:00Z');
      spyOn(TestBed.inject(ServerClock), 'nowInterval').and.returnValue({
        lowerUtc: nowUtc,
        upperUtc: nowUtc,
      });

      await harness.as(device, async () => {
        const log = TestBed.inject(OperationLogStoreService);
        expect(await log.loadStateCache()).toBeNull();
        expect(await log.getOpsAfterSeq(0)).toEqual([]);
        await TestBed.inject(OperationLogHydratorService).hydrateStore();
        TestBed.inject(Store).dispatch(allDataWasLoaded());

        const taskId = 'first-weekly-task';
        await harness.dispatch(
          TaskSharedActions.addTask({
            task: { ...DEFAULT_TASK, id: taskId, projectId: INBOX_PROJECT.id },
            workContextType: WorkContextType.PROJECT,
            workContextId: INBOX_PROJECT.id,
            isAddToBacklog: false,
            isAddToBottom: false,
          }),
        );
        const added = await log.getOpsAfterSeq(0);
        expect(added.map(({ op }) => [op.actionType, op.entityId])).toEqual([
          [ActionType.TASK_SHARED_ADD, taskId],
        ]);

        const service = injector.get(WeeklyTaskService);
        const { week, rows } = await service.readOverview();
        const row = rows.find((candidate) => candidate.taskId === taskId);
        if (!row) throw new Error('Expected the first task in the weekly overview');
        expect(row.state).toBe('backlog');
        expect(row.availableActions).toContain('plan');

        const { opId } = await service
          .executeActiveLifecycle({
            kind: 'plan',
            taskId,
            requestId: 'first-plan',
            expectedToken: row.lifecycleToken,
            week,
          })
          .catch((error: unknown) => {
            const anchor = TestBed.inject(WeeklyOpsFreshness).installedBasis?.anchorSeq;
            const frontier = TestBed.inject(TabSeqFrontierService).frontierSeq;
            throw new Error(
              `First plan after TASK add at seq ${String(added[0]?.seq)}: ${String(error)} ` +
                `(hydration anchor ${String(anchor)}, live frontier ${String(frontier)})`,
              { cause: error },
            );
          });

        expect((await log.getOpsAfterSeq(0)).map(({ op }) => op.id)).toEqual([
          added[0].op.id,
          opId,
        ]);
        const plannedOverview = await service.readOverview();
        expect(
          plannedOverview.rows.find((candidate) => candidate.taskId === taskId)?.state,
        ).toBe('planned');
      });
    } finally {
      injector.destroy();
      device.db.close();
      SyncFuzzHarness.dispose();
    }
  }, 15_000);
});
