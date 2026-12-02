import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { ActionType, extractActionPayload } from '../../../op-log/core/operation.types';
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
import { WeeklyTaskService } from './weekly-task.service';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';

describe('same-tab weekly planning', () => {
  it('persists a pending local edit before accepting the interrupted plan once', async () => {
    const harness = await SyncFuzzHarness.create();
    const source = await harness.addDevice('Source');
    const injector = createEnvironmentInjector(
      [WeeklyTaskService, { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: true }],
      TestBed.inject(EnvironmentInjector),
    );
    const taskId = 'weekly-task';
    const otherTaskId = 'ordinary-task';
    const updatedTitle = 'Updated during planning';
    const addTask = (id: string, title: string): Promise<void> =>
      harness.dispatch(
        TaskSharedActions.addTask({
          task: { ...DEFAULT_TASK, id, title, projectId: INBOX_PROJECT.id },
          workContextType: WorkContextType.PROJECT,
          workContextId: INBOX_PROJECT.id,
          isAddToBacklog: false,
          isAddToBottom: false,
        }),
      );

    try {
      await source.db.put(STORE_NAMES.CLIENT_ID, source.clientId, SINGLETON_KEY);
      const nowUtc = Date.parse('2026-12-30T12:00:00Z');
      spyOn(TestBed.inject(ServerClock), 'nowInterval').and.returnValue({
        lowerUtc: nowUtc,
        upperUtc: nowUtc,
      });
      await harness.as(source, async () => {
        TestBed.inject(Store).dispatch(allDataWasLoaded());
        await addTask(taskId, 'Task to plan');
      });
      await harness.restart(source);

      await harness.as(source, async () => {
        const store = TestBed.inject(Store);
        store.dispatch(allDataWasLoaded());
        const log = TestBed.inject(OperationLogStoreService);
        const before = await log.getLastSeq();
        await addTask(otherTaskId, 'Original title');
        const service = injector.get(WeeklyTaskService);
        const { week, rows } = await service.readOverview();
        const row = rows.find((candidate) => candidate.taskId === taskId);
        if (!row) throw new Error('Expected the active task in the weekly overview');

        let notifyReadStarted!: () => void;
        const readStarted = new Promise<void>((resolve) => (notifyReadStarted = resolve));
        let resumeRead!: () => void;
        const readPaused = new Promise<void>((resolve) => (resumeRead = resolve));
        const getLastSeq = log.getLastSeq.bind(log);
        const delayLogRead = spyOn(log, 'getLastSeq').and.callFake(async () => {
          delayLogRead.and.callThrough();
          notifyReadStarted();
          await readPaused;
          return getLastSeq();
        });

        const accepted = service.executeActiveLifecycle({
          kind: 'plan',
          taskId,
          requestId: 'plan',
          expectedToken: row.lifecycleToken,
          week,
        });
        try {
          await Promise.race([
            readStarted,
            accepted.then(() => {
              throw new Error('Plan completed before the log read was paused');
            }),
          ]);
          store.dispatch(
            TaskSharedActions.updateTask({
              task: { id: otherTaskId, changes: { title: updatedTitle } },
            }),
          );
        } finally {
          resumeRead();
        }
        const planned = await accepted;

        const ops = (await log.getOpsAfterSeq(before)).map(({ op }) => op);
        expect(ops.map(({ actionType, entityId }) => [actionType, entityId])).toEqual([
          [ActionType.TASK_SHARED_ADD, otherTaskId],
          [ActionType.TASK_SHARED_UPDATE, otherTaskId],
          [ActionType.TASK_SHARED_UPDATE, taskId],
        ]);
        expect(extractActionPayload(ops[1].payload)['task']).toEqual({
          id: otherTaskId,
          changes: { title: updatedTitle },
        });
        expect(ops[2].id).toBe(planned.opId);
        expect(extractActionPayload(ops[2].payload)['weeklyOutcome']).toEqual(
          jasmine.objectContaining({ kind: 'plan' }),
        );
      });

      await harness.restart(source);
      await harness.as(source, () => {
        const entities = TestBed.inject(Store).selectSignal(selectTaskEntities);
        expect(entities()[otherTaskId]?.title).toBe(updatedTitle);
        return Promise.resolve();
      });
    } finally {
      injector.destroy();
      source.db.close();
      SyncFuzzHarness.dispose();
    }
  }, 15_000);
});
