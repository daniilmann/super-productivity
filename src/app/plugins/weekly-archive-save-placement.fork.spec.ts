import { TestBed } from '@angular/core/testing';
import { ReducerManager, Store } from '@ngrx/store';
import type {
  WeeklySaveAttempt,
  WeeklyTaskCommand,
} from '@super-productivity/plugin-api';
import { type DBSchema, openDB, unwrap } from 'idb';
import {
  LAYOUT_FEATURE_NAME,
  layoutReducer,
} from '../core-ui/layout/store/layout.reducer';
import { ArchiveDbAdapter } from '../core/persistence/archive-db-adapter.service';
import type { ArchiveModel } from '../features/archive/archive.model';
import { INBOX_PROJECT } from '../features/project/project.const';
import { selectProjectFeatureState } from '../features/project/store/project.selectors';
import { SectionService } from '../features/section/section.service';
import { selectSectionFeatureState } from '../features/section/store/section.selectors';
import { selectTaskFeatureState } from '../features/tasks/store/task.selectors';
import { DEFAULT_TASK, type Task } from '../features/tasks/task.model';
import { WorkContextType } from '../features/work-context/work-context.model';
import { ActionType, OpType } from '../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { OperationLogSyncService } from '../op-log/sync/operation-log-sync.service';
import { OperationWriteFlushService } from '../op-log/sync/operation-write-flush.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { allDataWasLoaded } from '../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';
import type { RootState } from '../root-store/root-state';
import { ServerClock } from './save-confirmation/server-clock';
import { withWeeklyDocument } from './weekly-archive-reopen-document.fixture.spec';

const now = Date.parse('2026-07-26T21:00:00.000Z');
const projectId = INBOX_PROJECT.id;
const rootId = 'R';
const childId = 'S';
const otherId = 'independent-task';
const draftKey = 'reopen-archive';
const draftStore = 'drafts';

interface FormDraftDb extends DBSchema {
  drafts: { key: string; value: string };
}

interface FormDraft {
  attempt: WeeklySaveAttempt;
  applySaved: jasmine.Spy<WeeklySaveAttempt['applySaved']>;
  enqueueDelete: jasmine.Spy<() => void>;
  read: () => Promise<string | undefined>;
  close: () => void;
}

const ordinaryTask = (id: string, title: string): Task => ({
  ...DEFAULT_TASK,
  id,
  title,
  projectId,
  created: now - 60_000,
});

const archive = (...tasks: Task[]): ArchiveModel => ({
  task: {
    ids: tasks.map(({ id }) => id),
    entities: Object.fromEntries(tasks.map((task) => [task.id, task])),
  },
  timeTracking: { project: {}, tag: {} },
  lastTimeTrackingFlush: 0,
});

const createDraft = async (value: string): Promise<FormDraft> => {
  const db = await openDB<FormDraftDb>('weekly-placement-form', 1, {
    upgrade: (database) => {
      database.createObjectStore(draftStore);
    },
  });
  await db.put(draftStore, value, draftKey);
  const applySaved = jasmine.createSpy<WeeklySaveAttempt['applySaved']>('applySaved');
  const enqueueDelete = jasmine.createSpy<() => void>('enqueueDelete');
  const form = new AbortController();
  const attempt: WeeklySaveAttempt = {
    signal: form.signal,
    isCurrent: () => !form.signal.aborted,
    applySaved,
    prepare: () =>
      Promise.resolve((signal, inspected, failed) => {
        const tx = unwrap(db).transaction(draftStore, 'readwrite');
        const drafts = tx.objectStore(draftStore);
        const read = drafts.get(draftKey);
        tx.onabort = () => {
          failed();
        };
        read.onsuccess = () => {
          if (signal.aborted) return;
          if (read.result === undefined) inspected({ kind: 'absent' });
          else if (read.result !== value) inspected({ kind: 'different' });
          else
            inspected({
              kind: 'matched',
              enqueueDelete: () => {
                if (signal.aborted) return false;
                drafts.delete(draftKey);
                enqueueDelete();
                return true;
              },
            });
        };
      }),
  };
  return {
    attempt,
    applySaved,
    enqueueDelete,
    read: () => db.get(draftStore, draftKey),
    close: (): void => {
      form.abort();
      db.close();
    },
  };
};

describe('ordinary archive restore save receipt after section placement', () => {
  let harness: SyncFuzzHarness;
  let device: FuzzDevice;

  beforeEach(async () => {
    harness = await SyncFuzzHarness.create();
    device = await harness.addDevice('WeeklyArchivePlacement');
    await device.db.put(STORE_NAMES.CLIENT_ID, device.clientId, SINGLETON_KEY);
    await harness.restart(device);
    TestBed.inject(ReducerManager).addReducer(LAYOUT_FEATURE_NAME, layoutReducer);
    (Date.now as jasmine.Spy<typeof Date.now>).and.returnValue(now);
    spyOn(TestBed.inject(ServerClock), 'nowInterval').and.returnValue({
      lowerUtc: now,
      upperUtc: now,
    });
  });

  afterEach(() => {
    for (const testDevice of harness.devices) testDevice.db.close();
    SyncFuzzHarness.dispose();
  });

  const cases = [
    { label: 'keeps the draft after moving the restored root', move: rootId },
    { label: 'confirms and clears the draft with the original placement' },
    {
      label: 'confirms and clears the draft after moving only another task',
      move: otherId,
    },
  ];

  for (const { label, move } of cases) {
    it(
      label,
      async () => {
        await harness.as(device, async () => {
          const store = TestBed.inject<Store<RootState>>(Store);
          const sections = TestBed.inject(SectionService);
          const archives = TestBed.inject(ArchiveDbAdapter);
          const log = TestBed.inject(OperationLogStoreService);
          const flush = TestBed.inject(OperationWriteFlushService);
          store.dispatch(allDataWasLoaded());

          const sectionId = sections.addSection(
            'Destination',
            projectId,
            WorkContextType.PROJECT,
          );
          if (!sectionId) throw new Error('Expected the project section');
          let sourceSectionId: string | null = null;
          if (move === otherId) {
            sourceSectionId = sections.addSection(
              'Source',
              projectId,
              WorkContextType.PROJECT,
            );
            if (!sourceSectionId) throw new Error('Expected the other task section');
            await harness.dispatch(
              TaskSharedActions.addTask({
                task: ordinaryTask(otherId, 'Independent task'),
                workContextType: WorkContextType.PROJECT,
                workContextId: projectId,
                isAddToBacklog: false,
                isAddToBottom: false,
              }),
            );
            sections.addTaskToSection(sourceSectionId, otherId, null, null);
          }
          await flush.flushPendingWrites();
          const root = {
            ...ordinaryTask(rootId, 'Archived task'),
            subTaskIds: [childId],
          };
          const child = { ...ordinaryTask(childId, 'Archived child'), parentId: rootId };
          await archives.saveArchivesAtomic(archive(root, child), archive(child));

          const tasks = store.selectSignal(selectTaskFeatureState);
          const projects = store.selectSignal(selectProjectFeatureState);
          const sectionState = store.selectSignal(selectSectionFeatureState);
          const readArchives = (): Promise<
            [ArchiveModel | undefined, ArchiveModel | undefined]
          > => Promise.all([archives.loadArchiveYoung(), archives.loadArchiveOld()]);
          const beforeRestore = await log.getLastSeq();
          const upload = spyOn(device.client, 'uploadOps').and.callThrough();
          const uploadSnapshot = spyOn(device.client, 'uploadSnapshot').and.callThrough();

          await withWeeklyDocument(async (api) => {
            const { rows, restorePreview } = await api.getWeeklyTaskOverview({
              restoreTaskId: rootId,
            });
            const row = rows.find(({ taskId }) => taskId === rootId);
            if (row?.source !== 'archive' || !restorePreview?.ok)
              throw new Error('Expected the archived task and its restore preview');
            expect(restorePreview.value.participantIds).toEqual([rootId, childId]);
            const intent: WeeklyTaskCommand = {
              version: 1,
              kind: 'reopen',
              taskId: rootId,
              requestId: draftKey,
              expectedToken: row.lifecycleToken,
              restoreToken: restorePreview.value.token,
            };
            const accepted = await api.sendWeeklyTaskIntent(
              { mode: 'submit', intent },
              'submit',
            );
            if (accepted.state !== 'accepted')
              throw new Error(
                `Expected the accepted restore, got ${JSON.stringify(accepted)}`,
              );
            const { ref } = accepted;
            const entries = await log.getOpsAfterSeq(beforeRestore);
            expect(entries).toHaveSize(1);
            const entry = entries[0];
            expect(entry).toEqual(
              jasmine.objectContaining({
                source: 'local',
                applicationStatus: 'applied',
                op: jasmine.objectContaining({
                  id: ref.opId,
                  actionType: ActionType.TASK_SHARED_RESTORE,
                  entityType: 'TASK',
                  entityId: rootId,
                  opType: OpType.Update,
                }),
              }),
            );
            const checkpoint = await archives.readLocalRestoreCheckpoint(entry);
            expect(checkpoint.completed).toEqual({ young: true, old: true });
            const restoredArchives = await readArchives();
            expect(restoredArchives.map((part) => part?.task)).toEqual([
              archive().task,
              archive().task,
            ]);
            expect(tasks().entities[rootId]).toEqual(
              jasmine.objectContaining({
                projectId,
                subTaskIds: [childId],
                isDone: false,
              }),
            );
            expect(tasks().entities[childId]?.parentId).toBe(rootId);
            expect(projects().entities[projectId]?.taskIds).toContain(rootId);
            expect(sectionState().entities[sectionId]?.taskIds).toEqual([]);
            if (sourceSectionId)
              expect(sectionState().entities[sourceSectionId]?.taskIds).toEqual([
                otherId,
              ]);
            expect(await log.readWeeklyExactUpload(ref.opId)).toBeUndefined();
            expect(await api.getWeeklyTaskSaveState(ref)).toEqual({
              state: 'pending',
              sync: 'ok',
            });

            const uploaded = await TestBed.inject(
              OperationLogSyncService,
            ).uploadPendingOps(device.client);
            expect(uploaded.kind).toBe('completed');
            expect(uploadSnapshot).not.toHaveBeenCalled();
            const sent = upload.calls.allArgs().flatMap(([ops]) => ops);
            expect(sent.filter(({ id }) => id === ref.opId)).toEqual([entry.op]);
            expect(harness.server.rows.filter(({ op }) => op.id === ref.opId)).toHaveSize(
              1,
            );
            const ack = await log.readWeeklyExactUpload(ref.opId);
            const synced = await log.getOpById(ref.opId);
            if (!ack || !synced)
              throw new Error('Expected the materialized exact upload ACK');
            expect(ack).toEqual(
              jasmine.objectContaining({
                opId: ref.opId,
                seq: entry.seq,
                clientId: device.clientId,
              }),
            );
            expect(synced.syncedAt).toEqual(jasmine.any(Number));
            const candidate = await api.getWeeklyTaskSaveState(ref);
            if (candidate.state !== 'saved')
              throw new Error(
                `Expected the initial saved receipt, got ${JSON.stringify(candidate)}`,
              );
            expect(candidate).toEqual({
              state: 'saved',
              sync: 'ok',
              resultId: ref.resultId,
              savedAt: ack.confirmedAt,
            });

            const unchangedTasks = structuredClone(tasks());
            const value = JSON.stringify({ intent, ref });
            const draft = await createDraft(value);
            try {
              if (move) {
                const beforeMove = await log.getLastSeq();
                sections.addTaskToSection(sectionId, move, null, sourceSectionId);
                await flush.flushPendingWrites();
                expect(sectionState().entities[sectionId]?.taskIds).toEqual([move]);
                if (sourceSectionId)
                  expect(sectionState().entities[sourceSectionId]?.taskIds).toEqual([]);
                expect(projects().entities[projectId]?.taskIds).toContain(rootId);
                expect(await log.getOpsAfterSeq(beforeMove)).toEqual([
                  jasmine.objectContaining({
                    source: 'local',
                    op: jasmine.objectContaining({
                      actionType: ActionType.SECTION_ADD_TASK,
                      entityType: 'SECTION',
                      entityId: sourceSectionId ?? sectionId,
                      entityIds: sourceSectionId
                        ? [sourceSectionId, sectionId]
                        : [sectionId],
                      opType: OpType.Move,
                    }),
                  }),
                ]);
              }
              expect(tasks()).toEqual(unchangedTasks);
              expect(await readArchives()).toEqual(restoredArchives);
              expect(await log.getOpById(ref.opId)).toEqual(synced);
              expect(await archives.readLocalRestoreCheckpoint(synced)).toEqual(
                checkpoint,
              );
              expect(await log.readWeeklyExactUpload(ref.opId)).toEqual(ack);
              expect(await draft.read()).toBe(value);

              // A new poll replaces the issued candidate, so apply it before polling again.
              const applied = await api.applyWeeklyTaskSave(candidate, draft.attempt);
              const fresh = await api.getWeeklyTaskSaveState(ref);
              if (move === rootId) {
                expect([{ state: 'superseded' }, { state: 'unknown', reason: 'proof' }])
                  .withContext('application of the pre-move receipt')
                  .toContain(applied);
                expect([
                  { state: 'superseded', sync: 'ok' },
                  { state: 'unknown', sync: 'ok' },
                ])
                  .withContext('fresh save state after moving R')
                  .toContain(fresh);
                expect(draft.applySaved).not.toHaveBeenCalled();
                expect(draft.enqueueDelete).not.toHaveBeenCalled();
                expect(await draft.read())
                  .withContext('persisted form after moving R')
                  .toBe(value);
              } else {
                expect(applied).toEqual({ state: 'saved', draft: 'deleteQueued' });
                expect(fresh).toEqual(candidate);
                expect(draft.applySaved).toHaveBeenCalledOnceWith(candidate);
                expect(draft.enqueueDelete).toHaveBeenCalledTimes(1);
                expect(await draft.read()).toBeUndefined();
              }
            } finally {
              draft.close();
            }
          });
        });
      },
      15_000,
    );
  }
});
