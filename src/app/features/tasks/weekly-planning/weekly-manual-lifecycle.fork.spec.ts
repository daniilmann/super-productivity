import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Store, type Action } from '@ngrx/store';
import { firstValueFrom } from 'rxjs';
import { OperationApplierService } from '../../../op-log/apply/operation-applier.service';
import {
  ActionType,
  extractActionPayload,
  OpType,
  type Operation,
} from '../../../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../../../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../../../op-log/persistence/operation-log-store.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../../../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { OperationWriteFlushService } from '../../../op-log/sync/operation-write-flush.service';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { allDataWasLoaded } from '../../../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import { INBOX_PROJECT } from '../../project/project.const';
import { WorkContextType } from '../../work-context/work-context.model';
import { selectTaskEntities } from '../store/task.selectors';
import { DEFAULT_TASK, type Task } from '../task.model';
import {
  getWeeklyToken,
  isKnownWeeklyPlanning,
  prepareWeeklyTransition,
} from './weekly-task-state';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';
import { WeeklyTaskService } from './weekly-task.service';

interface ManualCloseCommand {
  executeActiveLifecycle(intent: {
    kind: 'close';
    taskId: string;
    requestId: string;
    expectedToken: string;
  }): Promise<{ opId: string }>;
}

const endUtc = Date.parse('2027-01-03T21:00:00Z');
const returnFromAssignment = {
  assignmentId: 'current-week',
  endUtc,
  endDate: '2027-01-04',
  zone: 'Europe/Moscow',
};
const assignment = {
  ...returnFromAssignment,
  startUtc: Date.parse('2026-12-27T21:00:00Z'),
};
const t0 = {
  assignmentId: 'previous-week',
  endUtc: assignment.startUtc,
  endDate: '2026-12-28',
  zone: assignment.zone,
};
const plan = { clientId: 'planning-device', opId: assignment.assignmentId };
const openTask: Task = {
  ...DEFAULT_TASK,
  id: 'weekly-task',
  title: 'Review the weekly plan',
  projectId: INBOX_PROJECT.id,
  created: assignment.startUtc,
  weeklyPlanning: {
    format: 1,
    revision: {
      rank: { m: 2, idM: plan, a: 0, idA: null },
      origin: plan,
      acceptedAtUtc: assignment.startUtc,
      cutoff: 'none',
    },
    assignment,
    lastReturn: t0,
  },
};
const cases = [
  { label: 'at endUtc - 1', nowUtc: endUtc - 1, cutoff: 'before', lastReturn: t0 },
  {
    label: 'at endUtc',
    nowUtc: endUtc,
    cutoff: 'atOrAfter',
    lastReturn: returnFromAssignment,
  },
] as const;
const intervalAt = (nowUtc: number): { lowerUtc: number; upperUtc: number } => ({
  lowerUtc: nowUtc,
  upperUtc: nowUtc,
});

const readTask = async (): Promise<Task> => {
  const task = (await firstValueFrom(TestBed.inject(Store).select(selectTaskEntities)))[
    openTask.id
  ];
  if (!task) throw new Error('Expected the original task in the active store');
  return task;
};

const lifecycleOf = ({
  id,
  isDone,
  doneOn,
  wontDoOn,
  weeklyPlanning,
}: Task): Pick<Task, 'id' | 'isDone' | 'doneOn' | 'wontDoOn' | 'weeklyPlanning'> => ({
  id,
  isDone,
  doneOn,
  wontDoOn,
  weeklyPlanning,
});

describe('manual weekly close through capture and replay', () => {
  const devices: FuzzDevice[] = [];
  let commandInjector: EnvironmentInjector | undefined;

  afterEach(() => {
    commandInjector?.destroy();
    commandInjector = undefined;
    for (const device of devices.splice(0)) device.db.close();
    SyncFuzzHarness.dispose();
  });

  for (const { label, nowUtc, cutoff, lastReturn } of cases) {
    it(`captures one close ${label} and applies it with the original time on late replay`, async () => {
      const sourceHarness = await SyncFuzzHarness.create();
      const source = await sourceHarness.addDevice('Source');
      devices.push(source);
      await source.db.put(STORE_NAMES.CLIENT_ID, source.clientId, SINGLETON_KEY);
      (Date.now as jasmine.Spy<typeof Date.now>).and.returnValue(nowUtc - 60_000);
      spyOn(TestBed.inject(ServerClock), 'nowInterval').and.returnValue(
        intervalAt(nowUtc),
      );

      await sourceHarness.as(source, async () => {
        TestBed.inject(Store).dispatch(allDataWasLoaded());
        await sourceHarness.dispatch(
          TaskSharedActions.addTask({
            task: structuredClone(openTask),
            workContextType: WorkContextType.PROJECT,
            workContextId: openTask.projectId,
            isAddToBacklog: false,
            isAddToBottom: false,
          }),
        );
        expect(lifecycleOf(await readTask())).toEqual(lifecycleOf(openTask));
      });
      const initialState = structuredClone(source.state);
      await sourceHarness.restart(source);
      const injector = createEnvironmentInjector(
        [WeeklyTaskService, { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: true }],
        TestBed.inject(EnvironmentInjector),
      );
      commandInjector = injector;
      const { closed: sourceTask, op } = await sourceHarness.as(source, async () => {
        TestBed.inject(Store).dispatch(allDataWasLoaded());
        const service = injector.get(WeeklyTaskService) as WeeklyTaskService &
          ManualCloseCommand;
        const { rows } = await service.readOverview();
        const row = rows.find(({ taskId }) => taskId === openTask.id);
        if (!row) throw new Error('Expected the active task in the weekly overview');
        expect(row.availableActions).toContain('close');

        const log = TestBed.inject(OperationLogStoreService);
        const beforeCloseSeq = await log.getLastSeq();
        const store: { dispatch(action: Action): void } = TestBed.inject(Store);
        const dispatch = spyOn(store, 'dispatch').and.callThrough();
        const { opId } = await service.executeActiveLifecycle({
          kind: 'close',
          taskId: openTask.id,
          requestId: 'manual-close',
          expectedToken: row.lifecycleToken,
        });

        const entry = await log.getOpById(opId);
        if (!entry) throw new Error('Expected the confirmed operation in OPS on return');
        await TestBed.inject(OperationWriteFlushService).flushPendingWrites();
        expect(await log.getOpsAfterSeq(beforeCloseSeq)).toEqual([entry]);

        const updateTask = {
          id: openTask.id,
          changes: jasmine.objectContaining({ isDone: true, doneOn: nowUtc }),
        };
        const updates = dispatch.calls
          .allArgs()
          .map(([action]) => action)
          .filter((action) => action.type === TaskSharedActions.updateTask.type);
        expect(updates).toEqual([
          jasmine.objectContaining({ task: jasmine.objectContaining(updateTask) }),
        ]);
        expect(entry.source).toBe('local');
        expect(entry.op).toEqual(
          jasmine.objectContaining({
            id: opId,
            clientId: source.clientId,
            actionType: ActionType.TASK_SHARED_UPDATE,
            entityType: 'TASK',
            entityId: openTask.id,
            opType: OpType.Update,
            timestamp: nowUtc,
          }),
        );
        expect(extractActionPayload(entry.op.payload)['task']).toEqual(
          jasmine.objectContaining(updateTask),
        );

        const closed = await readTask();
        expect(closed.id).toBe(openTask.id);
        expect(closed.isDone).toBeTrue();
        expect(closed.doneOn).toBe(nowUtc);
        expect(closed.wontDoOn).toBeUndefined();
        const planning = closed.weeklyPlanning;
        if (!isKnownWeeklyPlanning(planning))
          throw new Error('Expected the saved weekly lifecycle');
        expect(planning.assignment).toBeUndefined();
        expect(planning.lastReturn).toEqual(lastReturn);
        expect(planning.revision).toEqual(
          jasmine.objectContaining({
            acceptedAtUtc: nowUtc,
            cutoff,
            origin: { clientId: source.clientId, opId },
          }),
        );
        return { closed, op: JSON.parse(JSON.stringify(entry.op)) as Operation };
      });
      injector.destroy();
      commandInjector = undefined;

      // The receiver starts with the same active task and its own empty OPS store.
      const receiverHarness = await SyncFuzzHarness.create();
      const receiver = await receiverHarness.addDevice('Receiver');
      devices.push(receiver);
      receiver.state = initialState;
      const deliveredAt = endUtc + 86_400_000;
      (Date.now as jasmine.Spy<typeof Date.now>).and.returnValue(deliveredAt);
      spyOn(TestBed.inject(ServerClock), 'nowInterval').and.returnValue(
        intervalAt(deliveredAt),
      );
      await receiverHarness.as(receiver, async () => {
        expect(lifecycleOf(await readTask())).toEqual(lifecycleOf(openTask));
        const result = await TestBed.inject(OperationApplierService).applyOperations([
          op,
        ]);
        expect(result.appliedOps.map(({ id }) => id)).toEqual([op.id]);
        expect(result.reducerFailures ?? []).toEqual([]);
        expect(lifecycleOf(await readTask())).toEqual(lifecycleOf(sourceTask));
      });
      expect(
        await receiverHarness.as(receiver, () =>
          TestBed.inject(OperationLogStoreService).getOpsAfterSeq(0),
        ),
      ).toEqual([]);
    }, 15_000);
  }
});

describe('pure weekly close control', () => {
  for (const { label, nowUtc, cutoff, lastReturn } of cases) {
    it(`prepares a close ${label} with the expected return fact`, () => {
      const result = prepareWeeklyTransition(
        openTask,
        { kind: 'close' },
        {
          kind: 'manual',
          operation: { clientId: 'source', opId: 'close-control' },
          requestId: 'pure-close',
          expectedToken: getWeeklyToken(openTask, 'active'),
          time: { nowUtc, interval: intervalAt(nowUtc) },
        },
      );

      if (!result.ok) throw new Error(`Pure close preparation failed: ${result.error}`);
      expect(result.value.cutoff).toBe(cutoff);
      expect(result.value.extinguishedAssignmentId).toBe(assignment.assignmentId);
      expect(result.value.fields.isDone).toBeTrue();
      expect(result.value.fields.doneOn).toBe(nowUtc);
      expect(result.value.fields.weeklyPlanning?.assignment).toBeUndefined();
      expect(result.value.fields.weeklyPlanning?.lastReturn).toEqual(lastReturn);
    });
  }
});
