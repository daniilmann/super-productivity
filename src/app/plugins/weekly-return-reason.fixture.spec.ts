import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import type {
  AcceptedRef,
  WeeklyIframeMethods,
  WeeklySaveCandidate,
  WeeklyTaskCommand,
  WeeklyTaskOverviewRow,
  WeeklyTaskReturn,
} from '@super-productivity/plugin-api';
import { INBOX_PROJECT } from '../features/project/project.const';
import { selectTaskEntities } from '../features/tasks/store/task.selectors';
import { DEFAULT_TASK, type Task } from '../features/tasks/task.model';
import { getProductWeek } from '../features/tasks/weekly-planning/week-calendar';
import { isKnownWeeklyPlanning } from '../features/tasks/weekly-planning/weekly-task-state';
import {
  ActionType,
  extractActionPayload,
  OpType,
  type Operation,
  type OperationLogEntry,
} from '../op-log/core/operation.types';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { OperationLogSyncService } from '../op-log/sync/operation-log-sync.service';
import type {
  FuzzDevice,
  SyncFuzzHarness,
} from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';

export const taskId = 'returned-task';
export const beforeBoundary = Date.parse('2026-07-26T20:00:00Z');
export const boundary = Date.parse('2026-07-26T21:00:00Z');
export const previous = {
  assignmentId: 'earlier-assignment',
  endUtc: Date.parse('2026-07-19T21:00:00Z'),
  endDate: '2026-07-20',
  zone: 'Europe/Moscow',
};
const previousOrigin = { clientId: 'previous-device', opId: previous.assignmentId };
export const earlierNote = {
  noteId: 'earlier-note',
  revision: { clientId: 'previous-device', opId: 'earlier-note' },
  reason: 'Waiting for the previous review',
};
const adjustment = { transitionId: 'manual-removal', reason: 'Moved out of the plan' };

export const task: Task = {
  ...DEFAULT_TASK,
  id: taskId,
  title: 'Review the report',
  projectId: INBOX_PROJECT.id,
  created: previous.endUtc,
  deadlineDay: '2026-08-03',
  weeklyPlanning: {
    format: 1,
    revision: {
      rank: { m: 1, idM: previousOrigin, a: 0, idA: null },
      origin: previousOrigin,
      acceptedAtUtc: previous.endUtc,
      cutoff: 'atOrAfter',
    },
    lastReturn: previous,
    lastAdjustment: adjustment,
  },
  weeklyReturnNotes: { [previous.assignmentId]: earlierNote },
};

type CommandFields<T = WeeklyTaskCommand> = T extends WeeklyTaskCommand
  ? Omit<T, 'version' | 'taskId' | 'requestId' | 'expectedToken'>
  : never;

export const readRow = async (
  api: WeeklyIframeMethods,
): Promise<WeeklyTaskOverviewRow> => {
  const { rows } = await api.getWeeklyTaskOverview();
  const matches = rows.filter((row) => row.taskId === taskId);
  expect(matches).toHaveSize(1);
  const row = matches.at(0);
  if (!row) throw new Error('Expected the task in the weekly overview');
  return row;
};

export const submit = (
  api: WeeklyIframeMethods,
  row: WeeklyTaskOverviewRow,
  requestId: string,
  action: CommandFields,
): ReturnType<WeeklyIframeMethods['sendWeeklyTaskIntent']> =>
  api.sendWeeklyTaskIntent(
    {
      mode: 'submit',
      intent: {
        ...action,
        version: 1,
        taskId: row.taskId,
        expectedToken: row.lifecycleToken,
        requestId,
      },
    },
    'submit',
  );

export const requireAccepted = (
  reply: Awaited<ReturnType<typeof submit>>,
): AcceptedRef['ref'] => {
  if (reply.state !== 'accepted')
    throw new Error(`Expected an accepted command, received ${JSON.stringify(reply)}`);
  return reply.ref;
};

export const expectReturn = (
  row: WeeklyTaskOverviewRow,
  assignmentId: string,
  reason?: string,
  endUtc = boundary,
): void => {
  expect(row.lastReturn).toEqual({
    assignmentId,
    endUtc,
    endDate: getProductWeek(endUtc - 1).endDate,
    zone: 'Europe/Moscow',
    certainty: 'confirmed',
    ...(reason !== undefined && { reason }),
  });
};

export const readActive = (): Task => {
  const active = TestBed.inject(Store).selectSignal(selectTaskEntities)()[taskId];
  if (!active) throw new Error('Expected the active task');
  return active;
};

export const plan = async (
  api: WeeklyIframeMethods,
  requestId: string,
): Promise<string> => {
  const overview = await api.getWeeklyTaskOverview();
  const row = overview.rows.find((item) => item.taskId === taskId);
  if (!row) throw new Error('Expected the task before planning');
  requireAccepted(
    await submit(api, row, requestId, { kind: 'plan', week: overview.week }),
  );
  const { weeklyPlanning } = readActive();
  if (!isKnownWeeklyPlanning(weeklyPlanning) || !weeklyPlanning.assignment)
    throw new Error('Expected the new assignment');
  return weeklyPlanning.assignment.assignmentId;
};

export const writeReason = async (
  api: WeeklyIframeMethods,
  device: FuzzDevice,
  row: WeeklyTaskOverviewRow,
  requestId: string,
  reason: string,
): Promise<{ ref: AcceptedRef['ref']; entry: OperationLogEntry }> => {
  const log = TestBed.inject(OperationLogStoreService);
  const seq = await log.getLastSeq();
  const fact = confirmedReturn(row);
  const ref = requireAccepted(
    await submit(api, row, requestId, {
      kind: 'setReturnReason',
      assignmentId: fact.assignmentId,
      reason,
    }),
  );
  const entries = await log.getOpsAfterSeq(seq);
  expect(entries).toHaveSize(1);
  const entry = entries.at(0);
  if (!entry) throw new Error('Expected the captured reason edit in OPS');
  expect(entry).toEqual(
    jasmine.objectContaining({
      source: 'local',
      op: jasmine.objectContaining({
        id: ref.opId,
        clientId: device.clientId,
        entityId: taskId,
        entityType: 'TASK',
        opType: OpType.Update,
        actionType: ActionType.TASK_SHARED_UPDATE,
      }),
    }),
  );
  return { ref, entry };
};

export const upload = async (device: FuzzDevice): Promise<void> => {
  const uploaded = await TestBed.inject(OperationLogSyncService).uploadPendingOps(
    device.client,
  );
  expect(uploaded.kind).toBe('completed');
};

export const expectSaved = async (
  api: WeeklyIframeMethods,
  { ref, entry }: Awaited<ReturnType<typeof writeReason>>,
  server: SyncFuzzHarness['server'],
): Promise<WeeklySaveCandidate> => {
  const ack = await TestBed.inject(OperationLogStoreService).readWeeklyExactUpload(
    ref.opId,
  );
  if (!ack)
    throw new Error('Expected the exact upload acknowledgement for the reason edit');
  expect(ack).toEqual(
    jasmine.objectContaining({
      opId: ref.opId,
      clientId: entry.op.clientId,
      seq: entry.seq,
    }),
  );
  expect(server.rows.filter(({ op }) => op.id === ref.opId)).toHaveSize(1);
  const saved = await api.getWeeklyTaskSaveState(ref);
  expect(saved).toEqual({
    state: 'saved',
    sync: 'ok',
    resultId: ref.resultId,
    savedAt: ack.confirmedAt,
  });
  if (saved.state !== 'saved') throw new Error('Expected the exact saved result');
  return saved;
};

export const expectStoredReason = (
  current: Task,
  original: Task,
  assignmentId: string,
  op: Operation,
  reason: string,
): void => {
  const notes = current.weeklyReturnNotes;
  const note = notes?.[assignmentId];
  if (!note) throw new Error('Expected the stored return reason');
  expect(note).toEqual(
    jasmine.objectContaining({
      noteId: jasmine.any(String),
      revision: jasmine.objectContaining({ clientId: op.clientId, opId: op.id }),
      reason,
    }),
  );
  expect(current).toEqual({
    ...original,
    weeklyReturnNotes: { ...original.weeklyReturnNotes, [assignmentId]: note },
  });
  expect(extractActionPayload(op.payload)['task']).toEqual({
    id: taskId,
    changes: { weeklyReturnNotes: { [assignmentId]: note } },
  });
};

const confirmedReturn = (row: WeeklyTaskOverviewRow): WeeklyTaskReturn => {
  expect(row.availableActions).toContain('setReturnReason');
  if (row.lastReturn?.certainty !== 'confirmed')
    throw new Error('Expected a confirmed return before editing its reason');
  return row.lastReturn;
};
