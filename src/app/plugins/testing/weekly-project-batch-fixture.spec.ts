import { EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { Dictionary } from '@ngrx/entity';
import { Store } from '@ngrx/store';
import type { BatchOperation } from '@super-productivity/plugin-api';
import { firstValueFrom } from 'rxjs';
import { DEFAULT_PROJECT, INBOX_PROJECT } from '../../features/project/project.const';
import { addProject } from '../../features/project/store/project.actions';
import { selectTaskEntities } from '../../features/tasks/store/task.selectors';
import { DEFAULT_TASK, type Task } from '../../features/tasks/task.model';
import { getWeekBounds } from '../../features/tasks/weekly-planning/week-calendar';
import type { WeeklyBatchOutcome } from '../../features/tasks/weekly-planning/weekly-batch-outcome';
import { WorkContextType } from '../../features/work-context/work-context.model';
import { convertOpToAction } from '../../op-log/apply/operation-converter.util';
import { OperationApplierService } from '../../op-log/apply/operation-applier.service';
import {
  ActionType,
  OpType,
  type Operation,
  type OperationLogEntry,
} from '../../op-log/core/operation.types';
import type { ApplyOperationsResult } from '../../op-log/core/types/apply.types';
import { SINGLETON_KEY, STORE_NAMES } from '../../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../../op-log/persistence/operation-log-store.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { validateOperationPayload } from '../../op-log/validation/validate-operation-payload';
import { TaskSharedActions } from '../../root-store/meta/task-shared.actions';
import type { PluginAPI } from '../plugin-api';
import { ServerClock } from '../save-confirmation/server-clock';
import {
  createWeeklyTaskPluginTestInjector,
  openWeeklyTaskPluginTestApi,
} from '../weekly-task-plugin-test-injector';

export const PROJECT_ID = INBOX_PROJECT.id;
export const TASK_ID = 'task-x';
export const CUTOFF = Date.parse('2027-01-03T21:00:00Z');
const WEEK = getWeekBounds(CUTOFF - 1, { zone: 'Europe/Moscow', weekStart: 1 });
export const ASSIGNMENT = { ...WEEK, assignmentId: 'assignment-x' };
const PLAN_OPERATION = { clientId: 'planner', opId: ASSIGNMENT.assignmentId };
export const PLAN_REVISION = {
  rank: { m: 1, idM: PLAN_OPERATION, a: 0, idA: null },
  origin: PLAN_OPERATION,
  acceptedAtUtc: WEEK.startUtc,
  cutoff: 'none',
} as const;

export const OTHER_PROJECT_ID = 'project-q';

export const setTime = (time: number): void => {
  (Date.now as jasmine.Spy<typeof Date.now>).and.returnValue(time);
};

export const readTasks = (): Promise<Dictionary<Task>> =>
  firstValueFrom(TestBed.inject(Store).select(selectTaskEntities));

export const readRequiredTask = async (id: string): Promise<Task> => {
  const task = (await readTasks())[id];
  if (!task) throw new Error('The task fixture is missing from the Store');
  return task;
};

export const readLog = (): Promise<OperationLogEntry[]> =>
  TestBed.inject(OperationLogStoreService).getOpsAfterSeq(0);

export const readBatch = ({ payload }: Operation): Record<string, unknown> => {
  if (payload && typeof payload === 'object' && 'actionPayload' in payload) {
    const { actionPayload } = payload;
    if (actionPayload && typeof actionPayload === 'object') {
      return actionPayload as Record<string, unknown>;
    }
  }
  throw new Error('Expected the persisted batch actionPayload envelope');
};

export const outcomeOf = (op: Operation): WeeklyBatchOutcome | undefined =>
  readBatch(op)['weeklyOutcome'] as WeeklyBatchOutcome | undefined;

// Both consumers support the persisted envelope and the older flat payload shape.
const payloadVariants = (op: Operation): [string, Operation][] => [
  ['persisted envelope', op],
  ['flat payload', { ...op, payload: readBatch(op) }],
];

export const expectValid = (op: Operation): void => {
  for (const [shape, variant] of payloadVariants(op)) {
    expect(validateOperationPayload(variant).success).withContext(shape).toBeTrue();
    expect(() => convertOpToAction(variant))
      .withContext(shape)
      .not.toThrow();
  }
};

export const expectInvalid = (op: Operation): void => {
  for (const [shape, variant] of payloadVariants(op)) {
    expect(validateOperationPayload(variant).success).withContext(shape).toBeFalse();
    expect(() => convertOpToAction(variant))
      .withContext(shape)
      .toThrowError();
  }
};

interface WeeklyBatchTest {
  harness: SyncFuzzHarness;
  source: FuzzDevice;
  receiver: FuzzDevice;
  nowInterval: jasmine.Spy<ServerClock['nowInterval']>;
  openPlugin: (writeEnabled: boolean) => Promise<PluginAPI>;
  addTask: (id: string, weekly: boolean, overrides?: Partial<Task>) => Promise<void>;
  addOtherProject: () => Promise<void>;
  capture: (
    plugin: PluginAPI,
    operations: BatchOperation[],
    acceptedAt?: number,
  ) => Promise<{ op: Operation; createdTaskIds: Record<string, string> }>;
  deliver: (
    op: Operation,
    device?: FuzzDevice,
    deliveredAt?: number,
  ) => Promise<ApplyOperationsResult>;
  expectApplied: (
    op: Operation,
    device?: FuzzDevice,
    deliveredAt?: number,
  ) => Promise<void>;
  destroy: () => void;
}

export const createWeeklyBatchTest = async (
  projectId = PROJECT_ID,
): Promise<WeeklyBatchTest> => {
  const harness = await SyncFuzzHarness.create();
  const source = await harness.addDevice('Source');
  const receiver = await harness.addDevice('Receiver');
  for (const { db, clientId } of harness.devices) {
    await db.put(STORE_NAMES.CLIENT_ID, clientId, SINGLETON_KEY);
  }
  const nowInterval = spyOn(TestBed.inject(ServerClock), 'nowInterval');
  let pluginInjector: EnvironmentInjector | undefined;

  const openPlugin = (writeEnabled: boolean): Promise<PluginAPI> => {
    const injector = createWeeklyTaskPluginTestInjector(
      TestBed.inject(EnvironmentInjector),
      writeEnabled,
    );
    pluginInjector = injector;
    return harness.as(source, () => openWeeklyTaskPluginTestApi(injector));
  };

  const addTask = (
    id: string,
    weekly: boolean,
    overrides: Partial<Task> = {},
  ): Promise<void> => {
    const assignmentId = id === TASK_ID ? ASSIGNMENT.assignmentId : `assignment-${id}`;
    const operation = { ...PLAN_OPERATION, opId: assignmentId };
    const task: Task = {
      ...DEFAULT_TASK,
      id,
      projectId,
      title: 'Open X',
      notes: 'Clear this note',
      created: WEEK.startUtc,
      ...(weekly && {
        weeklyPlanning: {
          format: 1,
          revision: {
            ...PLAN_REVISION,
            origin: operation,
            rank: { ...PLAN_REVISION.rank, idM: operation },
          },
          assignment: { ...ASSIGNMENT, assignmentId },
        },
      }),
      ...overrides,
    };
    return harness.as(source, () =>
      harness.dispatch(
        TaskSharedActions.addTask({
          task,
          workContextType: WorkContextType.PROJECT,
          workContextId: task.projectId,
          isAddToBacklog: false,
          isAddToBottom: false,
        }),
      ),
    );
  };

  const addOtherProject = (): Promise<void> =>
    harness.as(source, () =>
      harness.dispatch(
        addProject({ project: { ...DEFAULT_PROJECT, id: OTHER_PROJECT_ID, title: 'Q' } }),
      ),
    );

  const capture = async (
    plugin: PluginAPI,
    operations: BatchOperation[],
    acceptedAt = CUTOFF,
  ): Promise<{ op: Operation; createdTaskIds: Record<string, string> }> => {
    setTime(acceptedAt - 60_000);
    nowInterval.and.returnValue({ lowerUtc: acceptedAt, upperUtc: acceptedAt });
    const previousLog = await harness.as(source, readLog);
    const result = await harness.as(source, () =>
      plugin.batchUpdateForProject({ projectId, operations }),
    );
    expect(result.success).toBeTrue();
    const tail = (await harness.as(source, readLog)).slice(previousLog.length);
    expect(tail.length).toBe(1);
    const entry = tail.at(0);
    if (!entry) throw new Error('Expected the public batch in OPS');
    expect(entry.op).toEqual(
      jasmine.objectContaining({
        actionType: ActionType.TASK_SHARED_BATCH_UPDATE_PROJECT,
        opType: OpType.Batch,
        entityType: 'PROJECT',
        entityId: projectId,
        schemaVersion: 4,
      }),
    );
    return {
      op: JSON.parse(JSON.stringify(entry.op)) as Operation,
      createdTaskIds: result.createdTaskIds,
    };
  };

  const deliver = (
    op: Operation,
    device = receiver,
    deliveredAt = CUTOFF + 86_400_000,
  ): Promise<ApplyOperationsResult> => {
    setTime(deliveredAt);
    nowInterval.and.returnValue(undefined);
    return harness.as(device, () =>
      TestBed.inject(OperationApplierService).applyOperations([op]),
    );
  };

  const expectApplied = async (
    op: Operation,
    device = receiver,
    deliveredAt?: number,
  ): Promise<void> => {
    const result = await deliver(op, device, deliveredAt);
    expect(result.appliedOps.map(({ id }) => id)).toEqual([op.id]);
    expect(result.reducerFailures ?? []).toEqual([]);
  };

  const destroy = (): void => {
    pluginInjector?.destroy();
    for (const { db } of harness.devices) db.close();
    SyncFuzzHarness.dispose();
  };

  return {
    harness,
    source,
    receiver,
    nowInterval,
    openPlugin,
    addTask,
    addOtherProject,
    capture,
    deliver,
    expectApplied,
    destroy,
  };
};
