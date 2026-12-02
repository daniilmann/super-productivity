import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import type {
  AcceptedRef,
  WeeklyTaskCommand,
  WeeklyTaskOverviewRow,
} from '@super-productivity/plugin-api';
import { of } from 'rxjs';
import { INBOX_PROJECT } from '../features/project/project.const';
import { selectTaskEntities } from '../features/tasks/store/task.selectors';
import { DEFAULT_TASK, type Task } from '../features/tasks/task.model';
import type { WeeklyOperation } from '../features/tasks/weekly-planning/weekly-task-state';
import { WEEKLY_TASK_WRITE_ENABLED } from '../features/tasks/weekly-planning/weekly-task-write-gate';
import { WeeklyTaskService } from '../features/tasks/weekly-planning/weekly-task.service';
import { WorkContextType } from '../features/work-context/work-context.model';
import { SyncWrapperService } from '../imex/sync/sync-wrapper.service';
import { ActionType, extractActionPayload, OpType } from '../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import type { WeeklyExactUpload } from '../op-log/persistence/weekly-exact-upload';
import { OperationWriteFlushService } from '../op-log/sync/operation-write-flush.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { allDataWasLoaded } from '../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';
import { IS_ONLINE$ } from '../util/is-online.token';
import { ServerClock } from './save-confirmation/server-clock';
import { WeeklyTaskSaveState } from './save-confirmation/weekly-task-save-state';
import { WeeklyTaskCommandRegistry } from './weekly-task-command-registry';
import {
  createForkTaskMethods,
  createWeeklyReadPermit,
  WEEKLY_TASK_PLUGIN_ID,
} from './weekly-task-port';

const now = Date.parse('2026-12-30T12:00:00Z');
const assignment = {
  assignmentId: 'original-assignment',
  startUtc: Date.parse('2026-12-27T21:00:00Z'),
  endUtc: Date.parse('2027-01-03T21:00:00Z'),
  endDate: '2027-01-04',
  zone: 'Europe/Moscow',
};
const planOrigin = { clientId: 'planning-device', opId: assignment.assignmentId };
const original: Task = {
  ...DEFAULT_TASK,
  id: 'weekly-priority-task',
  title: 'Review the weekly plan',
  projectId: INBOX_PROJECT.id,
  created: assignment.startUtc,
  priority: 'medium',
  dueWithTime: Date.parse('2026-12-31T12:00:00Z'),
  deadlineWithTime: Date.parse('2027-01-01T12:00:00Z'),
  remindAt: Date.parse('2026-12-31T11:00:00Z'),
  reminderId: 'existing-reminder',
  deadlineRemindAt: Date.parse('2027-01-01T11:00:00Z'),
  attachments: [
    { id: 'existing-link', type: 'LINK', path: 'https://example.test/weekly-plan' },
  ],
  weeklyPlanning: {
    format: 1,
    revision: {
      rank: { m: 1, idM: planOrigin, a: 0, idA: null },
      origin: planOrigin,
      acceptedAtUtc: assignment.startUtc,
      cutoff: 'none',
    },
    assignment,
  },
};

const unchangedFields = (task: Task): object => ({
  id: task.id,
  title: task.title,
  projectId: task.projectId,
  tagIds: task.tagIds,
  attachments: task.attachments,
  dueDay: task.dueDay,
  dueWithTime: task.dueWithTime,
  deadlineDay: task.deadlineDay,
  deadlineWithTime: task.deadlineWithTime,
  remindAt: task.remindAt,
  reminderId: task.reminderId,
  deadlineRemindAt: task.deadlineRemindAt,
  isDone: task.isDone,
  doneOn: task.doneOn,
  wontDoOn: task.wontDoOn,
  weeklyPlanning: task.weeklyPlanning,
});

interface ConfirmedPriority {
  ref: AcceptedRef['ref'];
  priorityToken: string;
  proof: WeeklyExactUpload;
}

const priorityPatch = (
  priority: WeeklyTaskOverviewRow['priority'],
  origin: WeeklyOperation,
): object => ({
  id: original.id,
  changes: {
    priority,
    weeklyFieldOrigins: { priority: jasmine.objectContaining(origin) },
  },
});

describe('manual weekly priority through the public command and sync', () => {
  it('updates and clears legacy priority and distinguishes separate writes of the same value', async () => {
    const harness = await SyncFuzzHarness.create();
    const source = await harness.addDevice('WeeklyPriorityWriter');
    const reader = await harness.addDevice('WeeklyPriorityReader');
    const scope = createEnvironmentInjector(
      [
        WeeklyTaskService,
        WeeklyTaskCommandRegistry,
        WeeklyTaskSaveState,
        { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: true },
        { provide: IS_ONLINE$, useValue: of(true) },
        { provide: SyncWrapperService, useValue: { syncState$: of('IN_SYNC') } },
      ],
      TestBed.inject(EnvironmentInjector),
    );
    const store = TestBed.inject(Store);
    const tasks = store.selectSignal(selectTaskEntities);
    const log = TestBed.inject(OperationLogStoreService);
    const flush = TestBed.inject(OperationWriteFlushService);
    const plugin = createForkTaskMethods(scope, WEEKLY_TASK_PLUGIN_ID);
    const isCurrent = (): boolean => true;
    const permit = createWeeklyReadPermit(isCurrent);

    const read = async (): Promise<{ task: Task; row: WeeklyTaskOverviewRow }> => {
      const { rows } = await plugin.getWeeklyTaskOverview({}, permit);
      expect(rows.map(({ taskId }) => taskId)).toEqual([original.id]);
      const row = rows.find(({ taskId }) => taskId === original.id);
      const task = tasks()[original.id];
      if (!task || !row)
        throw new Error('Expected the active task in Store and overview');
      expect(unchangedFields(task)).toEqual(unchangedFields(original));
      expect(row).toEqual(
        jasmine.objectContaining({
          taskId: original.id,
          source: 'active',
          state: 'planned',
          deadlineDay: null,
          deadlineWithTime: original.deadlineWithTime,
        }),
      );
      return { task, row };
    };

    const sync = async (device: FuzzDevice): Promise<void> => {
      const synced = await harness.sync(device);
      expect(synced).withContext(JSON.stringify(harness.events)).toBeTrue();
      if (!synced) throw new Error(`Sync failed for ${device.name}`);
    };

    try {
      (Date.now as jasmine.Spy<typeof Date.now>).and.returnValue(now);
      spyOn(TestBed.inject(ServerClock), 'nowInterval').and.returnValue({
        lowerUtc: now,
        upperUtc: now,
      });
      for (const device of [source, reader]) {
        await device.db.put(STORE_NAMES.CLIENT_ID, device.clientId, SINGLETON_KEY);
        await harness.restart(device);
      }
      await harness.as(source, async () => {
        store.dispatch(allDataWasLoaded());
        await harness.dispatch(
          TaskSharedActions.addTask({
            task: structuredClone(original),
            workContextType: WorkContextType.PROJECT,
            workContextId: original.projectId,
            isAddToBacklog: false,
            isAddToBottom: false,
          }),
        );
      });
      await sync(source);
      await sync(reader);
      const legacy = await harness.as(source, read);
      const remoteLegacy = await harness.as(reader, read);
      for (const { task, row } of [legacy, remoteLegacy]) {
        expect(task.priority).toBe('medium');
        expect(row.priority).toBe(2);
      }

      let firstWrite: ConfirmedPriority | undefined;
      for (const [step, priority] of ([1, 2, 1, 3, null] as const).entries()) {
        const writer = await harness.as(source, async () => {
          const { row } = await read();
          expect(row.availableActions).toContain('setPriority');
          const before = await log.getLastSeq();
          const intent = {
            version: 1,
            kind: 'setPriority',
            taskId: row.taskId,
            requestId: `priority-${String(step)}`,
            expectedToken: row.lifecycleToken,
            expectedPriorityToken: row.priorityToken,
            priority,
          } satisfies WeeklyTaskCommand;
          const request = { mode: 'submit', intent } as const;
          const context = plugin.bindWeeklyTaskMessage(request, isCurrent)(isCurrent);
          const accepted = await context.runWeeklyIntent(request, (run) => run());
          if (accepted.state !== 'accepted')
            throw new Error('Expected an accepted priority command');
          const { ref } = accepted;
          const entry = await log.getOpById(ref.opId);
          if (!entry) throw new Error('Expected the accepted priority operation in OPS');
          await flush.flushPendingWrites();
          expect(await log.getOpsAfterSeq(before)).toEqual([entry]);
          expect(entry.source).toBe('local');
          expect(entry.op).toEqual(
            jasmine.objectContaining({
              id: ref.opId,
              clientId: source.clientId,
              entityId: original.id,
              entityType: 'TASK',
              opType: OpType.Update,
              actionType: ActionType.TASK_SHARED_UPDATE,
            }),
          );
          const origin = { clientId: source.clientId, opId: ref.opId };
          expect(extractActionPayload(entry.op.payload)['task']).toEqual(
            priorityPatch(priority, origin),
          );
          const current = await read();
          expect(current.task.priority).toBe(priority);
          const fieldOrigin = current.task.weeklyFieldOrigins?.priority;
          expect(fieldOrigin).toEqual(jasmine.objectContaining(origin));
          expect(current.row.priority).toBe(priority);
          expect(current.row.lifecycleToken).toBe(row.lifecycleToken);
          expect(current.row.priorityToken).not.toBe(row.priorityToken);
          return { ref, origin, fieldOrigin, priorityToken: current.row.priorityToken };
        });

        await sync(source);
        const uploadProof = await harness.as(source, async () => {
          const proof = await log.readWeeklyExactUpload(writer.ref.opId);
          if (!proof)
            throw new Error('Expected exact upload evidence on the original OPS row');
          expect(proof).toEqual(jasmine.objectContaining(writer.origin));
          expect(await plugin.getWeeklyTaskSaveState(writer.ref, permit)).toEqual({
            state: 'saved',
            sync: 'ok',
            resultId: writer.ref.resultId,
            savedAt: proof.confirmedAt,
          });
          if (step === 2) {
            if (!firstWrite)
              throw new Error('Expected the first write to have been saved');
            expect(writer.priorityToken).not.toBe(firstWrite.priorityToken);
            expect(await log.readWeeklyExactUpload(firstWrite.ref.opId)).toEqual(
              firstWrite.proof,
            );
            expect(await plugin.getWeeklyTaskSaveState(firstWrite.ref, permit)).toEqual({
              state: 'superseded',
              sync: 'ok',
            });
          }
          return proof;
        });
        if (step === 0) firstWrite = { ...writer, proof: uploadProof };

        const beforeReplay = await harness.as(reader, () => log.getLastSeq());
        await sync(reader);
        await harness.as(reader, async () => {
          const entries = await log.getOpsAfterSeq(beforeReplay);
          expect(
            entries.map(({ op, source: side }) => [op.id, op.clientId, side]),
          ).toEqual([[writer.origin.opId, writer.origin.clientId, 'remote']]);
          const entry = entries.find(({ op }) => op.id === writer.ref.opId);
          if (!entry)
            throw new Error('Expected the original operation in the reader log');
          expect(extractActionPayload(entry.op.payload)['task']).toEqual(
            priorityPatch(priority, writer.origin),
          );
          const { task, row } = await read();
          expect(task.priority).toBe(priority);
          expect(task.weeklyFieldOrigins?.priority).toEqual(writer.fieldOrigin);
          expect(row.priority).toBe(priority);
        });
      }
    } finally {
      scope.destroy();
      source.db.close();
      reader.db.close();
      SyncFuzzHarness.dispose();
    }
  }, 15_000);
});
