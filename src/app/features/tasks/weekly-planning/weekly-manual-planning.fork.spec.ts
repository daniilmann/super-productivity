import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import type {
  WeeklyTaskOverviewRow,
  WeeklyTaskOverviewWeek,
} from '@super-productivity/plugin-api';
import { OpType } from '../../../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../../../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../../../op-log/persistence/operation-log-store.service';
import { SyncFuzzHarness } from '../../../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { allDataWasLoaded } from '../../../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import { INBOX_PROJECT } from '../../project/project.const';
import { WorkContextType } from '../../work-context/work-context.model';
import { selectTaskEntities } from '../store/task.selectors';
import { DEFAULT_TASK } from '../task.model';
import { isKnownWeeklyPlanning, type WeeklyPlanning } from './weekly-task-state';
import { WeeklyTaskService } from './weekly-task.service';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';

describe('manual weekly planning', () => {
  it('plans the shown week and records an adjustment when unplanned', async () => {
    const harness = await SyncFuzzHarness.create();
    const source = await harness.addDevice('Source');
    let injector: EnvironmentInjector | undefined;
    try {
      await source.db.put(STORE_NAMES.CLIENT_ID, source.clientId, SINGLETON_KEY);
      const nowUtc = Date.parse('2026-12-30T12:00:00Z');
      spyOn(TestBed.inject(ServerClock), 'nowInterval').and.returnValue({
        lowerUtc: nowUtc,
        upperUtc: nowUtc,
      });
      injector = createEnvironmentInjector(
        [WeeklyTaskService, { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: true }],
        TestBed.inject(EnvironmentInjector),
      );
      const service = injector.get(WeeklyTaskService);
      const taskId = 'weekly-task';
      await harness.as(source, async () => {
        const store = TestBed.inject(Store);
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
      });
      await harness.restart(source);
      await harness.as(source, async () => {
        const store = TestBed.inject(Store);
        store.dispatch(allDataWasLoaded());
        const entities = store.selectSignal(selectTaskEntities);
        const log = TestBed.inject(OperationLogStoreService);
        const before = await log.getLastSeq();
        const readOverview = async (): Promise<{
          week: WeeklyTaskOverviewWeek;
          row: WeeklyTaskOverviewRow;
        }> => {
          const { week, rows } = await service.readOverview();
          const row = rows.find((candidate) => candidate.taskId === taskId);
          if (!row) throw new Error('Expected the active task in the weekly overview');
          return { week, row };
        };
        const { week, row: backlog } = await readOverview();
        const planned = await service.executeActiveLifecycle({
          kind: 'plan',
          taskId,
          requestId: 'plan',
          expectedToken: backlog.lifecycleToken,
          week,
        });
        const readPlanning = (): WeeklyPlanning => {
          const planning = entities()[taskId]?.weeklyPlanning;
          if (!isKnownWeeklyPlanning(planning))
            throw new Error('Expected weekly planning');
          return planning;
        };
        expect(readPlanning().assignment).toEqual({
          ...week,
          assignmentId: planned.opId,
        });
        const { row } = await readOverview();
        expect(row.state).toBe('planned');
        const reason = 'Make room for another task';
        const unplanned = await service.executeActiveLifecycle({
          kind: 'unplan',
          taskId,
          requestId: 'unplan',
          expectedToken: row.lifecycleToken,
          reason,
        });
        expect(readPlanning().assignment).toBeUndefined();
        expect(readPlanning().lastReturn).toBeUndefined();
        expect(readPlanning().lastAdjustment).toEqual({
          transitionId: unplanned.opId,
          reason,
        });
        expect(entities()[taskId]?.modified).toBe(nowUtc);
        expect(
          (await log.getOpsAfterSeq(before)).map(({ op }) => [op.id, op.opType]),
        ).toEqual([
          [planned.opId, OpType.Update],
          [unplanned.opId, OpType.Update],
        ]);
      });
    } finally {
      injector?.destroy();
      source.db.close();
      SyncFuzzHarness.dispose();
    }
  }, 15_000);
});
