import type { BatchOperation, BatchTaskUpdate } from '@super-productivity/plugin-api';
import { getDoneDateOrigin } from '../features/tasks/weekly-planning/weekly-task-done-date';
import { readFormatOnePlanningForTest } from '../features/tasks/weekly-planning/weekly-task-test-fixtures';
import { toLwwUpdateActionType } from '../op-log/core/lww-update-action-types';
import { ActionType, OpType, type Operation } from '../op-log/core/operation.types';
import type { FuzzDevice } from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';
import type { PluginAPI } from './plugin-api';
import {
  CUTOFF,
  createWeeklyBatchTest,
  expectInvalid,
  expectValid,
  OTHER_PROJECT_ID,
  outcomeOf,
  PROJECT_ID,
  readBatch,
  readRequiredTask,
  readTasks,
  TASK_ID,
} from './testing/weekly-project-batch-fixture.spec';

const NEIGHBOR = 'task-y';
const PARENT = 'parent';
const CREATED = 'temp-new';
const CREATE: BatchOperation = {
  type: 'create',
  tempId: CREATED,
  data: { title: 'Created by the batch' },
};

const patch = (taskId: string, updates: BatchTaskUpdate['updates']): BatchTaskUpdate => ({
  type: 'update',
  taskId,
  updates,
});
const close = patch(TASK_ID, { isDone: true });
const reopen = patch(TASK_ID, { isDone: false });
const neighboringPatch = patch(NEIGHBOR, { title: 'Changed by the batch' });
const withNeighbor = [close, neighboringPatch];
describe('replay of a public weekly project batch', () => {
  let fixture: Awaited<ReturnType<typeof createWeeklyBatchTest>>;
  let plugin: PluginAPI;
  let destroy: (() => void) | undefined;
  let source: FuzzDevice;
  let receiver: FuzzDevice;

  beforeEach(async () => {
    fixture = await createWeeklyBatchTest();
    destroy = fixture.destroy;
    ({ source, receiver } = fixture);
    plugin = await fixture.openPlugin(true);
  }, 15_000);

  afterEach(() => {
    destroy?.();
    destroy = undefined;
  });

  const capture = (
    operations: BatchOperation[],
    acceptedAt?: number,
  ): ReturnType<typeof fixture.capture> =>
    fixture.capture(plugin, operations, acceptedAt);

  const expectReplayRejected = async (
    op: Operation,
    diagnostic?: RegExp,
  ): Promise<void> => {
    const { harness } = fixture;
    const before = structuredClone(await harness.as(receiver, readTasks));
    const result = await fixture.deliver(op);
    expect(result.appliedOps).toEqual([]);
    expect(result.reducerFailures?.map(({ op: failed }) => failed.id)).toEqual([op.id]);
    if (diagnostic)
      expect(result.reducerFailures?.[0]?.error.message).toMatch(diagnostic);
    expect(await harness.as(receiver, readTasks)).toEqual(before);
  };

  it('refuses replay in project P when the captured task now belongs to Q', async () => {
    const { harness } = fixture;
    await fixture.addOtherProject();
    await fixture.addTask(TASK_ID, true);
    await fixture.addTask(NEIGHBOR, false);
    receiver.state = structuredClone(source.state);
    const { op } = await capture(withNeighbor, CUTOFF - 1);
    const local = await harness.as(source, readTasks);
    expect(local[TASK_ID]?.isDone).toBeTrue();
    expect(local[NEIGHBOR]?.title).toEqual(neighboringPatch.updates.title);

    await harness.as(receiver, async () => {
      const task = await readRequiredTask(TASK_ID);
      await harness.dispatch(
        TaskSharedActions.moveToOtherProject({
          task: { ...task, subTasks: [] },
          targetProjectId: OTHER_PROJECT_ID,
        }),
      );
    });
    const moved = await harness.as(receiver, () => readRequiredTask(TASK_ID));
    expect(moved.projectId).toEqual(OTHER_PROJECT_ID);
    expectValid(op);
    await expectReplayRejected(op);
  });

  it('omits the weekly outcome when close and reopen are followed by deletion', async () => {
    await fixture.addTask(TASK_ID, true);
    receiver.state = structuredClone(source.state);
    const { op } = await capture([close, reopen, { type: 'delete', taskId: TASK_ID }]);

    expect(Object.hasOwn(readBatch(op), 'weeklyOutcome')).toBeFalse();
    await fixture.expectApplied(op);
    for (const device of [source, receiver]) {
      expect((await fixture.harness.as(device, readTasks))[TASK_ID]).toBeUndefined();
    }
  });

  it('keeps only the surviving weekly outcome when the closed child is deleted with its parent', async () => {
    const child = 'child';
    await fixture.addTask(PARENT, false, { subTaskIds: [child] });
    await fixture.addTask(child, true, { parentId: PARENT });
    await fixture.addTask(TASK_ID, true);
    receiver.state = structuredClone(source.state);
    const { op } = await capture([
      patch(child, { isDone: true }),
      close,
      { type: 'delete', taskId: PARENT },
    ]);

    expect(Object.keys(outcomeOf(op) ?? {})).toEqual([TASK_ID]);
    await fixture.expectApplied(op);
    for (const device of [source, receiver]) {
      const tasks = await fixture.harness.as(device, readTasks);
      expect(tasks[PARENT]).toBeUndefined();
      expect(tasks[child]).toBeUndefined();
      expect(tasks[TASK_ID]?.isDone).toBeTrue();
    }
  });

  const captureTransitions = async (): Promise<Operation> => {
    await fixture.addTask(TASK_ID, true);
    await fixture.addTask(NEIGHBOR, true);
    receiver.state = structuredClone(source.state);
    const { op } = await capture([
      close,
      patch(NEIGHBOR, { isDone: true }),
      reopen,
      reopen,
    ]);
    return op;
  };

  it('captures one final outcome per survivor and ranks only actual transitions', async () => {
    const op = await captureTransitions();
    const outcomes = outcomeOf(op);
    const identity = { clientId: op.clientId, opId: op.id };
    expect(Object.keys(outcomes ?? {}).sort()).toEqual([TASK_ID, NEIGHBOR]);
    expect(outcomes?.[TASK_ID]).toEqual(
      jasmine.objectContaining({
        kind: 'reopen',
        expectedToken: jasmine.objectContaining({
          native: [true, CUTOFF, null],
          revision: jasmine.objectContaining({
            rank: { m: 2, idM: identity, a: 0, idA: null },
          }),
        }),
      }),
    );
    expectValid(op);
    await fixture.expectApplied(op);
    for (const [id, isDone, rank] of [
      [TASK_ID, false, 3],
      [NEIGHBOR, true, 2],
    ] as const) {
      const fields = outcomes?.[id]?.fields;
      expect(fields?.weeklyPlanning.revision.rank).toEqual({
        m: rank,
        idM: identity,
        a: 0,
        idA: null,
      });
      expect(fields?.isDone).toBe(isDone);
      for (const device of [source, receiver]) {
        const task = await fixture.harness.as(device, () => readRequiredTask(id));
        expect(task.weeklyPlanning).toEqual(fields?.weeklyPlanning);
        expect(task.isDone).toBe(isDone);
        expect(task.doneOn).toEqual(isDone ? CUTOFF : undefined);
        expect(task.wontDoOn).toBeUndefined();
      }
    }
  });

  it('rejects a claimed intermediate rank when the preceding close is absent', async () => {
    const op = await captureTransitions();
    expectValid(op);
    readBatch(op)['operations'] = [patch(NEIGHBOR, { isDone: true }), reopen, reopen];
    expectInvalid(op);
  });

  const captureCloseWithNeighbor = async (): Promise<Operation> => {
    await fixture.addTask(TASK_ID, true);
    await fixture.addTask(NEIGHBOR, false);
    receiver.state = structuredClone(source.state);
    return (await capture(withNeighbor)).op;
  };

  it('reports rankConflict for a different lastReturn and leaves the neighboring task untouched', async () => {
    const op = await captureCloseWithNeighbor();
    await fixture.expectApplied(op);
    const change = outcomeOf(op)?.[TASK_ID];
    if (!change?.fields.weeklyPlanning.lastReturn)
      throw new Error('Expected a captured T0 at cutoff');
    const { weeklyPlanning: planning } = change.fields;
    const { harness } = fixture;
    await harness.as(receiver, () =>
      harness.dispatch(
        TaskSharedActions.updateTask({
          task: { id: NEIGHBOR, changes: { title: 'Edited on the receiver' } },
        }),
      ),
    );
    const damaged = structuredClone(op);
    readBatch(damaged)['weeklyOutcome'] = {
      [TASK_ID]: {
        ...change,
        fields: {
          ...change.fields,
          weeklyPlanning: {
            ...planning,
            lastReturn: {
              ...change.fields.weeklyPlanning.lastReturn,
              assignmentId: 'other-assignment',
            },
          },
        },
      },
    };
    expectValid(damaged);
    await expectReplayRejected(damaged, /rankConflict/);
  });

  it('keeps the proven analytics date correction, original rank and T0 on exact repeat', async () => {
    const { harness } = fixture;
    const op = await captureCloseWithNeighbor();
    await fixture.expectApplied(op);
    const terminal = await harness.as(receiver, () => readRequiredTask(TASK_ID));
    const planning = readFormatOnePlanningForTest(terminal.weeklyPlanning);
    if (!planning?.lastReturn) throw new Error('Expected a captured T0 at cutoff');
    const correctedAt = CUTOFF + 120_000;
    const edit = { clientId: 'analytics', opId: 'analytics-date-edit' };
    const proof = {
      taskId: TASK_ID,
      revision: planning.revision,
      original: { doneOn: CUTOFF, wontDoOn: null },
      accepted: { doneOn: correctedAt, wontDoOn: null },
      edit,
      sequence: 1,
    };
    await fixture.expectApplied({
      ...op,
      id: edit.opId,
      clientId: edit.clientId,
      vectorClock: { ...op.vectorClock, [edit.clientId]: 1 },
      timestamp: correctedAt,
      entityId: TASK_ID,
      entityType: 'TASK',
      opType: OpType.Update,
      actionType: toLwwUpdateActionType('TASK'),
      payload: {
        actionPayload: {
          id: TASK_ID,
          isDone: true,
          doneOn: correctedAt,
          weeklyPlanning: planning,
          weeklyFieldOrigins: { doneDate: proof },
        },
        entityChanges: [],
        lwwUpdateMode: 'patch',
      },
    });
    const corrected = await harness.as(receiver, () => readRequiredTask(TASK_ID));
    expect(corrected.doneOn).toBe(correctedAt);
    expect(getDoneDateOrigin(corrected)).toEqual(proof);

    await fixture.expectApplied(op);
    const repeated = await harness.as(receiver, () => readRequiredTask(TASK_ID));
    expect(repeated).toEqual(corrected);
    expect(repeated.weeklyPlanning).toEqual(planning);
  });

  it('keeps the newer lifecycle for a lower rank and applies independent fields', async () => {
    const { harness } = fixture;
    const older = await captureCloseWithNeighbor();
    const { op: newer } = await capture(
      [reopen, patch(NEIGHBOR, { title: 'Changed by the later batch' })],
      CUTOFF + 1,
    );
    await fixture.expectApplied(older);
    await fixture.expectApplied(newer);
    const current = await harness.as(receiver, () => readRequiredTask(TASK_ID));
    expect(current.isDone).toBeFalse();
    expect(readFormatOnePlanningForTest(current.weeklyPlanning)?.revision.rank.m).toBe(3);

    await fixture.expectApplied(older);
    const tasks = await harness.as(receiver, readTasks);
    expect(tasks[TASK_ID]).toEqual(current);
    expect(tasks[NEIGHBOR]?.title).toEqual(neighboringPatch.updates.title);
  });

  const captureWithCreate = async (): ReturnType<typeof capture> => {
    await fixture.addTask(TASK_ID, true);
    receiver.state = structuredClone(source.state);
    return capture([close, CREATE]);
  };

  it('replays the captured close and create with the same IDs and dates on two clocks', async () => {
    const { harness, nowInterval } = fixture;
    const { op, createdTaskIds } = await captureWithCreate();
    const second = await harness.addDevice('Second receiver');
    second.state = structuredClone(receiver.state);
    const id = createdTaskIds[CREATED];
    const local = await harness.as(source, readTasks);
    expectValid(op);
    expect(readBatch(op)['createdTaskIds']).toEqual({ [CREATED]: id });
    expect(readBatch(op)['createdTaskTimestamp']).toBe(CUTOFF - 60_000);
    expect(local[id]).toEqual(jasmine.objectContaining({ id, created: CUTOFF - 60_000 }));
    expect(local[TASK_ID]).toEqual(
      jasmine.objectContaining({
        isDone: true,
        doneOn: CUTOFF,
        wontDoOn: undefined,
      }),
    );
    expect(
      readFormatOnePlanningForTest(local[TASK_ID]?.weeklyPlanning)?.assignment,
    ).toBeUndefined();
    nowInterval.calls.reset();
    for (const [device, time] of [
      [receiver, CUTOFF + 1],
      [second, CUTOFF + 86_400_000],
    ] as const) {
      await fixture.expectApplied(op, device, time);
      await fixture.expectApplied(op, device, time + 1);
      expect(await harness.as(device, readTasks)).toEqual(local);
    }
    expect(nowInterval).not.toHaveBeenCalled();
  });

  it('rejects a captured close and create without its creation timestamp', async () => {
    const { op } = await captureWithCreate();
    expectValid(op);
    delete readBatch(op)['createdTaskTimestamp'];
    expectInvalid(op);
  });

  it('rejects a captured close and create without an ID for its create entry', async () => {
    const { op } = await captureWithCreate();
    expectValid(op);
    readBatch(op)['createdTaskIds'] = {};
    expectInvalid(op);
  });

  it('replays legacy lifecycle on an unranked task and only title and notes on a ranked task', async () => {
    const { harness } = fixture;
    await fixture.addTask(TASK_ID, true);
    await fixture.addTask(NEIGHBOR, false);
    receiver.state = structuredClone(source.state);
    const ranked = await harness.as(receiver, () => readRequiredTask(TASK_ID));
    const updates = { isDone: true, title: 'Legacy title', notes: 'Legacy notes' };
    const op: Operation = {
      id: 'legacy-batch',
      actionType: ActionType.TASK_SHARED_BATCH_UPDATE_PROJECT,
      opType: OpType.Batch,
      entityType: 'PROJECT',
      entityId: PROJECT_ID,
      clientId: 'legacy',
      vectorClock: { legacy: 1 },
      timestamp: CUTOFF - 1,
      schemaVersion: 4,
      payload: {
        projectId: PROJECT_ID,
        operations: [patch(TASK_ID, updates), patch(NEIGHBOR, updates)],
        createdTaskIds: {},
      },
    };
    await fixture.expectApplied(op);
    const tasks = await harness.as(receiver, readTasks);
    expect(tasks[TASK_ID]).toEqual({
      ...ranked,
      title: updates.title,
      notes: updates.notes,
    });
    expect(tasks[NEIGHBOR]).toEqual(jasmine.objectContaining(updates));
    expect(tasks[NEIGHBOR]?.weeklyPlanning).toBeUndefined();
    expect(tasks[NEIGHBOR]?.doneOn).toBeUndefined();
  });
});
