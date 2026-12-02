import { ApplicationRef } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { Store } from '@ngrx/store';
import { filter, firstValueFrom } from 'rxjs';
import { OperationApplierService } from '../../../op-log/apply/operation-applier.service';
import {
  ActionType,
  extractActionPayload,
  OpType,
  type Operation,
} from '../../../op-log/core/operation.types';
import { OperationLogStoreService } from '../../../op-log/persistence/operation-log-store.service';
import { OperationWriteFlushService } from '../../../op-log/sync/operation-write-flush.service';
import { allDataWasLoaded } from '../../../root-store/meta/all-data-was-loaded.actions';
import { DialogSelectDateTimeComponent } from '../dialog-select-date-time/dialog-select-date-time.component';
import { selectTaskEntities } from '../store/task.selectors';
import { TaskContextMenuInnerComponent } from '../task-context-menu/task-context-menu-inner/task-context-menu-inner.component';
import { TaskDetailPanelComponent } from '../task-detail-panel/task-detail-panel.component';
import type { Task } from '../task.model';
import {
  addTask,
  createNativeFormsFixture,
  cutoff,
  intervalAt,
  planned,
  readTask,
  reason,
  terminalAt,
  terminalTask,
} from './weekly-native-forms-fixture.spec';
import { getDoneDateOrigin, type WeeklyDoneDateOrigin } from './weekly-task-done-date';
import { getWeeklyState } from './weekly-task-state';

const oneWeekMs = 7 * 86_400_000;

const takeUpdate = async (
  after: number,
  task: { id: string; changes: Partial<Task> },
): Promise<Operation> => {
  await TestBed.inject(OperationWriteFlushService).flushPendingWrites();
  const entries = await TestBed.inject(OperationLogStoreService).getOpsAfterSeq(after);
  expect(entries.length).toBe(1);
  const entry = entries.at(0);
  if (!entry) throw new Error('Expected one captured task update');
  expect(entry.source).toBe('local');
  expect(entry.op).toEqual(
    jasmine.objectContaining({
      actionType: ActionType.TASK_SHARED_UPDATE,
      entityType: 'TASK',
      entityId: task.id,
      opType: OpType.Update,
    }),
  );
  expect(extractActionPayload(entry.op.payload)['task']).toEqual(task);
  return JSON.parse(JSON.stringify(entry.op)) as Operation;
};

describe('native weekly task forms', () => {
  const fixture = createNativeFormsFixture();

  afterEach(() => {
    fixture.destroy();
  });

  for (const attempt of ['dismiss', 'whitespace', 'confirm', 'legacy'] as const) {
    it(`handles cancellation from the native menu: ${attempt}`, async () => {
      const scope = await fixture.setup(attempt !== 'legacy');
      const { harness, source } = fixture;
      await harness.as(source, async () => {
        TestBed.inject(Store).dispatch(allDataWasLoaded());
        await addTask(harness, planned);
        const menu = fixture.createHost(TaskContextMenuInnerComponent, scope).instance;
        const log = TestBed.inject(OperationLogStoreService);
        const before = await log.getLastSeq();
        menu.setWontDo();

        const dialogs = scope.get(MatDialog).openDialogs;
        const nativeChanges = { isDone: true, doneOn: terminalAt, wontDoOn: terminalAt };
        if (attempt === 'legacy') {
          expect(dialogs).toHaveSize(0);
          const op = await takeUpdate(before, { id: planned.id, changes: nativeChanges });
          expect(extractActionPayload(op.payload)['weeklyOutcome']).toBeUndefined();
          expect(readTask()).toEqual(
            jasmine.objectContaining({ id: planned.id, ...nativeChanges }),
          );
          return;
        }

        expect(dialogs).withContext('cancellation reason dialog').toHaveSize(1);
        const dialog = dialogs.at(0);
        if (!dialog) return;
        await TestBed.inject(OperationWriteFlushService).flushPendingWrites();
        expect(await log.getOpsAfterSeq(before)).toEqual([]);
        scope.get(ApplicationRef).tick();
        const root = document.getElementById(dialog.id);
        if (!root) throw new Error('Expected a rendered reason dialog');
        const input = root.querySelector<HTMLTextAreaElement | HTMLInputElement>(
          'textarea, input:not([type]), input[type="text"]',
        );
        const confirm = [...root.querySelectorAll('button')].filter((button) =>
          /^cancel task$/i.test(button.textContent.trim()),
        );
        expect(root.textContent).toMatch(/reason/i);
        expect(root.textContent.match(/\?/g) ?? [])
          .withContext('one optional question')
          .toHaveSize(1);
        expect(confirm).toHaveSize(1);
        const submit = confirm.at(0);
        if (!input || !submit)
          throw new Error('Expected reason and confirmation controls');
        const closed = firstValueFrom(dialog.afterClosed());
        if (attempt === 'dismiss') {
          input.value = reason;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          dialog.close();
          await closed;
        } else {
          input.value = attempt === 'whitespace' ? '   ' : reason;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          scope.get(ApplicationRef).tick();
          submit.click();
        }

        if (attempt !== 'confirm') {
          await TestBed.inject(OperationWriteFlushService).flushPendingWrites();
          expect(await log.getOpsAfterSeq(before)).toEqual([]);
          expect(readTask()).toEqual(
            jasmine.objectContaining({ id: planned.id, isDone: false }),
          );
          if (attempt === 'whitespace') {
            expect(dialogs).toEqual([dialog]);
            expect(input.value).toBe('   ');
            dialog.close();
            await closed;
          }
          return;
        }

        await closed;
        const op = await takeUpdate(before, { id: planned.id, changes: nativeChanges });
        const cancellation = { transitionId: op.id, reason };
        const planning = jasmine.objectContaining({
          cancellation,
          lastReturn: planned.weeklyPlanning.lastReturn,
        });
        expect(extractActionPayload(op.payload)['weeklyOutcome']).toEqual(
          jasmine.objectContaining({
            kind: 'cancel',
            origin: 'manual',
            taskId: planned.id,
            operation: { clientId: source.clientId, opId: op.id },
            acceptedAtUtc: terminalAt,
            fields: jasmine.objectContaining({
              ...nativeChanges,
              weeklyPlanning: planning,
            }),
          }),
        );
        expect(readTask()).toEqual(
          jasmine.objectContaining({
            id: planned.id,
            ...nativeChanges,
            weeklyPlanning: planning,
          }),
        );
        expect(
          getWeeklyState(readTask(), {
            nowUtc: terminalAt,
            interval: intervalAt(terminalAt),
          }),
        ).toBe('cancelled');
      });
    }, 15_000);
  }

  for (const status of ['closed', 'cancelled'] as const) {
    it(`keeps the weekly ${status} branch and original date pair through edits and replay`, async () => {
      const scope = await fixture.setup(true);
      const { harness, source } = fixture;
      const terminal = terminalTask(status);
      const receiver = await harness.addDevice('Date replay');
      const panel = await harness.as(source, async () => {
        TestBed.inject(Store).dispatch(allDataWasLoaded());
        await addTask(harness, terminal);
        return fixture.createHost(TaskDetailPanelComponent, scope);
      });
      receiver.state = structuredClone(source.state);
      const original = { doneOn: terminalAt, wontDoOn: terminal.wontDoOn ?? null };
      const edits = [cutoff + 60_000, cutoff + 120_000];
      for (const [index, chosenDate] of edits.entries()) {
        const accepted = {
          doneOn: chosenDate,
          wontDoOn: status === 'cancelled' ? chosenDate : null,
        };
        const patch = {
          doneOn: chosenDate,
          ...(accepted.wontDoOn !== null && { wontDoOn: accepted.wontDoOn }),
        };
        const elapsedSinceCutoff = (index + 3) * 60_000;
        const observedAt = cutoff + elapsedSinceCutoff;
        const captured = await harness.as(source, async () => {
          fixture.setTime(observedAt);
          const taskBefore = readTask();
          panel.setInput('task', { ...taskBefore, subTasks: [] });
          const before = await TestBed.inject(OperationLogStoreService).getLastSeq();
          panel.instance.editCompleted();
          const dialogs = scope.get(MatDialog).openDialogs;
          expect(dialogs).toHaveSize(1);
          const dialog = dialogs.at(0);
          const editor: unknown = dialog?.componentInstance;
          if (!(editor instanceof DialogSelectDateTimeComponent))
            throw new Error('Expected the native date editor');
          expect(editor.dateTime()?.getTime()).toBe(taskBefore.doneOn);
          scope.get(ApplicationRef).tick();
          const updated = firstValueFrom(
            TestBed.inject(Store)
              .select(selectTaskEntities)
              .pipe(filter((entities) => entities[planned.id]?.doneOn === chosenDate)),
          );
          const chosen = new Date(chosenDate);
          editor.datepickerInput.control.setValue(chosen, {
            emitViewToModelChange: false,
          });
          editor.timepickerInput.control.setValue(chosen, {
            emitViewToModelChange: false,
          });
          editor.onDateTimeChange(chosen);
          editor.onSaveClick();
          await updated;
          const op = await takeUpdate(before, { id: planned.id, changes: patch });
          expect(op.timestamp).toBe(observedAt);
          const proof: WeeklyDoneDateOrigin = {
            taskId: planned.id,
            revision: terminal.weeklyPlanning.revision,
            original,
            accepted,
            edit: { clientId: source.clientId, opId: op.id },
            sequence: index + 1,
          };
          expect(extractActionPayload(op.payload)['weeklyOutcome'])
            .withContext('captured independent date origin')
            .toEqual(
              jasmine.objectContaining({
                origin: 'manual',
                fields: jasmine.objectContaining({
                  weeklyFieldOrigins: jasmine.objectContaining({ doneDate: proof }),
                }),
              }),
            );
          const edited = readTask();
          expect(getDoneDateOrigin(edited)).toEqual(proof);
          expect(edited.id).toBe(terminal.id);
          expect(edited.isDone).toBeTrue();
          expect(edited.doneOn).toBe(accepted.doneOn);
          expect(edited.wontDoOn ?? null).toBe(accepted.wontDoOn);
          expect(edited.weeklyPlanning).toEqual(terminal.weeklyPlanning);
          expect(
            getWeeklyState(edited, {
              nowUtc: observedAt,
              interval: intervalAt(observedAt),
            }),
          ).toBe(status);
          return { op, edited };
        });

        await harness.as(receiver, async () => {
          if (index > 0) fixture.setTime(observedAt + oneWeekMs);
          const result = await TestBed.inject(OperationApplierService).applyOperations([
            captured.op,
          ]);
          expect(result.appliedOps.map(({ id }) => id)).toEqual([captured.op.id]);
          expect(result.reducerFailures ?? []).toEqual([]);
          const replayed = readTask();
          expect(replayed.id).toBe(captured.edited.id);
          expect(replayed.isDone).toBe(captured.edited.isDone);
          expect(replayed.doneOn).toBe(captured.edited.doneOn);
          expect(replayed.wontDoOn).toBe(captured.edited.wontDoOn);
          expect(replayed.weeklyPlanning).toEqual(captured.edited.weeklyPlanning);
          expect(replayed.weeklyFieldOrigins).toEqual(captured.edited.weeklyFieldOrigins);
          expect(
            await TestBed.inject(OperationLogStoreService).getOpsAfterSeq(0),
          ).toEqual([]);
        });
      }
    }, 15_000);
  }
});
