import type { BatchOperation, BatchTaskCreate } from '@super-productivity/plugin-api';
import { readFormatOnePlanningForTest } from '../features/tasks/weekly-planning/weekly-task-test-fixtures';
import { validateOperationPayload } from '../op-log/validation/validate-operation-payload';
import type { PluginAPI } from './plugin-api';
import {
  ASSIGNMENT,
  CUTOFF,
  createWeeklyBatchTest,
  expectValid,
  OTHER_PROJECT_ID,
  outcomeOf,
  readBatch,
  readRequiredTask,
  readTasks,
  TASK_ID,
} from './testing/weekly-project-batch-fixture.spec';

const CLOSE: BatchOperation = {
  type: 'update',
  taskId: TASK_ID,
  updates: { isDone: true },
};
const PARENT = 'temp_parent';
const CHILD: BatchTaskCreate = {
  type: 'create',
  tempId: 'temp_child',
  data: { title: 'Child', parentId: PARENT },
};
const RETURN = {
  assignmentId: ASSIGNMENT.assignmentId,
  endUtc: CUTOFF,
  endDate: '2027-01-04',
  zone: ASSIGNMENT.zone,
};

describe('persistence of public weekly project batches', () => {
  let fixture: Awaited<ReturnType<typeof createWeeklyBatchTest>>;
  let plugin: PluginAPI;
  let destroy: (() => void) | undefined;

  beforeEach(async () => {
    fixture = await createWeeklyBatchTest(OTHER_PROJECT_ID);
    destroy = fixture.destroy;
    plugin = await fixture.openPlugin(true);
    await fixture.addOtherProject();
    await fixture.addTask(TASK_ID, true);
  }, 15_000);

  afterEach(() => {
    destroy?.();
    destroy = undefined;
  });

  const capture = (operations: BatchOperation[]): ReturnType<typeof fixture.capture> => {
    fixture.receiver.state = structuredClone(fixture.source.state);
    return fixture.capture(plugin, operations);
  };

  it('rejects a serialized cutoff close missing its saved return without changing the snapshot', async () => {
    const { op } = await capture([CLOSE]);
    expectValid(op);
    const incomplete = structuredClone(op);
    const planning = outcomeOf(incomplete)?.[TASK_ID]?.fields.weeklyPlanning;
    if (!planning?.lastReturn) throw new Error('Expected the serialized return fact');
    expect(planning.lastReturn).toEqual(RETURN);
    expect(Reflect.deleteProperty(planning, 'lastReturn')).toBeTrue();

    const { receiver } = fixture;
    const before = structuredClone(receiver.state);
    expect(validateOperationPayload(incomplete)).toEqual({
      success: false,
      error: 'Invalid weekly batch operation',
    });
    const result = await fixture.deliver(incomplete);
    expect(result.appliedOps).toEqual([]);
    expect(result.reducerFailures?.map(({ op: failed }) => failed.id)).toEqual([op.id]);
    expect(receiver.state).toEqual(before);
  });

  it('replays the unchanged cutoff close with its original return date and assignment ID', async () => {
    const { op } = await capture([CLOSE]);
    const captured = outcomeOf(op)?.[TASK_ID];
    expect(captured?.acceptedAtUtc).toBe(CUTOFF);
    expect(captured?.cutoff).toBe('atOrAfter');
    expect(captured?.fields.weeklyPlanning.lastReturn).toEqual(RETURN);
    expectValid(op);

    await fixture.expectApplied(op);
    const { harness, source, receiver } = fixture;
    for (const device of [source, receiver]) {
      const task = await harness.as(device, () => readRequiredTask(TASK_ID));
      expect(task.isDone).withContext(device.name).toBeTrue();
      expect(task.doneOn).withContext(device.name).toBe(CUTOFF);
      const planning = readFormatOnePlanningForTest(task.weeklyPlanning);
      expect(planning?.assignment).withContext(device.name).toBeUndefined();
      expect(planning?.lastReturn).withContext(device.name).toEqual(RETURN);
    }
  });

  const expectChildReplay = async (
    operations: BatchOperation[],
    resolveParent: (ids: Record<string, string>) => string,
  ): Promise<void> => {
    const { op, createdTaskIds } = await capture(operations);
    const id = createdTaskIds[CHILD.tempId];
    const parentId = resolveParent(createdTaskIds);
    const payload = readBatch(op);
    expect(id).toMatch(/\S/);
    expect(payload['createdTaskIds']).toEqual(createdTaskIds);
    expect(payload['operations']).toEqual(operations);
    expect(payload['createdTaskTimestamp']).toBe(CUTOFF - 60_000);
    expect(Object.keys(outcomeOf(op) ?? {})).toEqual([TASK_ID]);
    expectValid(op);

    await fixture.expectApplied(op);
    const { harness, source, receiver } = fixture;
    for (const device of [source, receiver]) {
      const tasks = await harness.as(device, readTasks);
      expect(tasks[id])
        .withContext(device.name)
        .toEqual(
          jasmine.objectContaining({
            id,
            parentId,
            projectId: OTHER_PROJECT_ID,
            created: CUTOFF - 60_000,
          }),
        );
      expect(tasks[parentId]?.subTaskIds).withContext(device.name).toEqual([id]);
      expect(tasks[TASK_ID]?.doneOn).withContext(device.name).toBe(CUTOFF);
    }
  };

  it('preserves an existing literal temp_parent in the request and in late replay', async () => {
    await fixture.addTask(PARENT, false, { title: 'Existing parent' });
    await expectChildReplay([CHILD, CLOSE], (ids) => {
      expect(Object.hasOwn(ids, PARENT)).toBeFalse();
      return PARENT;
    });
  });

  it('resolves a mapped temporary parent for the same child reference in late replay', async () => {
    await expectChildReplay(
      [{ type: 'create', tempId: PARENT, data: { title: 'New parent' } }, CHILD, CLOSE],
      (ids) => {
        expect(Object.hasOwn(ids, PARENT)).toBeTrue();
        expect(ids[PARENT]).toMatch(/\S/);
        expect(ids[PARENT]).not.toBe(PARENT);
        return ids[PARENT];
      },
    );
  });
});
