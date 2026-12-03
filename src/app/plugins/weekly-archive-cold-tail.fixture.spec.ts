import { createEnvironmentInjector, EnvironmentInjector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { EMPTY } from 'rxjs';
import { GlobalTrackingIntervalService } from '../core/global-tracking-interval/global-tracking-interval.service';
import type { ArchiveModel } from '../features/archive/archive.model';
import { TimeBlockDeleteSidecarService } from '../features/calendar-integration/time-block/time-block-delete-sidecar.service';
import { DeletedTagTitlesSidecarService } from '../features/issue/two-way-sync/deleted-tag-titles-sidecar.service';
import { DeletedTaskIssueSidecarService } from '../features/issue/two-way-sync/deleted-task-issue-sidecar.service';
import { MenuTreeService } from '../features/menu-tree/menu-tree.service';
import { INBOX_PROJECT } from '../features/project/project.const';
import { TagService } from '../features/tag/tag.service';
import { addSubTask } from '../features/tasks/store/task.actions';
import { TaskFocusService } from '../features/tasks/task-focus.service';
import { TaskMultiSelectService } from '../features/tasks/task-multi-select.service';
import type { Task } from '../features/tasks/task.model';
import { TaskService } from '../features/tasks/task.service';
import { WorkContextType } from '../features/work-context/work-context.model';
import { WorkContextService } from '../features/work-context/work-context.service';
import { OperationApplierService } from '../op-log/apply/operation-applier.service';
import { IncompleteRemoteOperationsError } from '../op-log/core/errors/sync-errors';
import {
  ActionType,
  type Operation,
  type OperationLogEntry,
} from '../op-log/core/operation.types';
import type { DownloadOutcome } from '../op-log/core/types/sync-results.types';
import { OperationLogSyncService } from '../op-log/sync/operation-log-sync.service';
import { OperationWriteFlushService } from '../op-log/sync/operation-write-flush.service';
import { SyncSessionValidationService } from '../op-log/sync/sync-session-validation.service';
import type {
  FuzzDevice,
  SyncFuzzHarness,
} from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import {
  active,
  archives,
  childId,
  expectSaved,
  log,
  participantIds,
  restore,
  rootId,
  task,
  useArchiveRestoreHarness,
} from './weekly-archive-cold-restore.fixture.spec';

export const anchorId = 'snapshot-anchor';
export const archiveMove = ActionType.TASK_SHARED_MOVE_TO_ARCHIVE;
export const archiveFlush = ActionType.ARCHIVE_FLUSH_YOUNG_TO_OLD;
export const archiveRestore = ActionType.TASK_SHARED_RESTORE;

const settleCapture = (): Promise<void> =>
  TestBed.inject(OperationWriteFlushService).flushPendingWrites();

// The transport omits undefined object fields when it serializes the OPS row.
export const wirePayload = (payload: unknown): unknown =>
  JSON.parse(JSON.stringify(payload));

type NativeArchiveFixture = Pick<
  ReturnType<typeof useArchiveRestoreHarness>,
  'harness' | 'author' | 'addRoot' | 'start'
> & {
  readonly tasks: TaskService;
  readonly tags: TagService;
};

export const useColdTailHarness = (): NativeArchiveFixture => {
  const fixture = useArchiveRestoreHarness();
  let commands: EnvironmentInjector | undefined;
  const nativeCommands = (): EnvironmentInjector => {
    if (!commands) throw new Error('Missing author command scope');
    return commands;
  };
  beforeEach(() => {
    // The author uses the real form services with the fixture Store and OPS.
    commands = createEnvironmentInjector(
      [
        TaskService,
        TaskFocusService,
        TaskMultiSelectService,
        DeletedTaskIssueSidecarService,
        TimeBlockDeleteSidecarService,
        TagService,
        DeletedTagTitlesSidecarService,
        MenuTreeService,
        { provide: Router, useValue: { url: '/' } satisfies Pick<Router, 'url'> },
        {
          provide: GlobalTrackingIntervalService,
          useValue: { tick$: EMPTY } satisfies Pick<
            GlobalTrackingIntervalService,
            'tick$'
          >,
        },
        {
          provide: WorkContextService,
          useValue: {
            activeWorkContextId: INBOX_PROJECT.id,
            activeWorkContextType: WorkContextType.PROJECT,
            activeWorkContext$: EMPTY,
            startableTasksForActiveContext: signal<Task[]>([]),
          } satisfies Pick<
            WorkContextService,
            | 'activeWorkContextId'
            | 'activeWorkContextType'
            | 'activeWorkContext$'
            | 'startableTasksForActiveContext'
          >,
        },
      ],
      TestBed.inject(EnvironmentInjector),
    );
  });
  afterEach(() => {
    commands?.destroy();
    commands = undefined;
  });
  return {
    addRoot: fixture.addRoot,
    start: fixture.start,
    get harness() {
      return fixture.harness;
    },
    get author() {
      return fixture.author;
    },
    get tasks() {
      return nativeCommands().get(TaskService);
    },
    get tags() {
      return nativeCommands().get(TagService);
    },
  };
};

export const closeTree = async (
  fixture: NativeArchiveFixture,
  doneOn: number,
  tagIds: string[] = [],
): Promise<void> => {
  const created = doneOn - 60_000;
  await fixture.addRoot(task(rootId, { created, tagIds }));
  await fixture.harness.dispatch(
    addSubTask({ task: task(childId, { created, parentId: rootId }), parentId: rootId }),
  );
  for (const id of participantIds) {
    await fixture.tasks.update(id, { isDone: true, doneOn });
    await settleCapture();
    expect(active().entities[id]).toEqual(
      jasmine.objectContaining({ id, isDone: true, doneOn }),
    );
  }
};

export const moveThroughTaskService = async (
  fixture: NativeArchiveFixture,
  id = rootId,
): Promise<OperationLogEntry[]> => {
  const { entities } = active();
  const root = entities[id];
  if (!root) throw new Error(`Missing active task ${id}`);
  const subTasks = root.subTaskIds.map((child) => {
    const subTask = entities[child];
    if (!subTask) throw new Error(`Missing active subtask ${child}`);
    return subTask;
  });
  await settleCapture();
  const before = await log().getLastSeq();
  await fixture.tasks.moveToArchive([{ ...root, subTasks }]);
  await settleCapture();
  return log().getOpsAfterSeq(before);
};

export const uploadSnapshot = async (author: FuzzDevice): Promise<void> => {
  expect(
    await TestBed.inject(OperationLogSyncService).forceUploadLocalState(author.client),
  ).toEqual({ hasUnresolvedOps: false });
};

export const syncDevice = async (
  harness: SyncFuzzHarness,
  device: FuzzDevice,
): Promise<void> => {
  expect(await harness.sync(device))
    .withContext(JSON.stringify({ client: device.name, events: harness.events }))
    .toBeTrue();
};

export const acceptRestore = async (
  harness: SyncFuzzHarness,
  author: FuzzDevice,
): Promise<OperationLogEntry> => {
  const upload = spyOn(author.client, 'uploadOps').and.callThrough();
  const accepted = await harness.as(author, restore);
  await syncDevice(harness, author);
  const responses = await Promise.all(
    upload.calls.all().map(({ returnValue }) => returnValue),
  );
  const row = harness.server.rows.find(({ op }) => op.id === accepted.ref.opId);
  if (!row) throw new Error('The server did not store the submitted restore');
  expect(
    responses
      .flatMap(({ results }) => results)
      .filter(({ opId }) => opId === accepted.ref.opId),
  ).toEqual([jasmine.objectContaining({ accepted: true, serverSeq: row.serverSeq })]);
  return harness.as(author, async () => {
    const original = await log().getOpById(accepted.ref.opId);
    const proof = await log().readWeeklyExactUpload(accepted.ref.opId);
    if (!original || !proof) throw new Error('Missing author OPS row or upload proof');
    expect(original.source).toBe('local');
    expect(original.op.actionType).toBe(archiveRestore);
    expect(original.op.clientId).toBe(author.clientId);
    expect(row.op.payload).toEqual(wirePayload(original.op.payload));
    expect(proof).toEqual(
      jasmine.objectContaining({ opId: original.op.id, seq: original.seq }),
    );
    await expectSaved(accepted.ref, proof.confirmedAt);
    return original;
  });
};

export const readArchivePair = (): Promise<
  [ArchiveModel | undefined, ArchiveModel | undefined]
> => Promise.all([archives().loadArchiveYoung(), archives().loadArchiveOld()]);

interface Placement {
  active: string[];
  young: string[];
  old: string[];
  rootChildren: string[] | undefined;
  childParent: string | undefined;
}

export const placement = async (): Promise<Placement> => {
  const { ids, entities } = active();
  const [young, old] = await readArchivePair();
  return {
    active: [...ids].sort(),
    young: [...(young?.task.ids ?? [])].sort(),
    old: [...(old?.task.ids ?? [])].sort(),
    rootChildren: entities[rootId]?.subTaskIds,
    childParent: entities[childId]?.parentId,
  };
};

export const restoredPlacement = (young: string[] = []): Placement => ({
  active: [...participantIds, anchorId].sort(),
  young,
  old: [],
  rootChildren: [childId],
  childParent: rootId,
});

export const download = (
  device: FuzzDevice,
  isNeverSynced = true,
): Promise<DownloadOutcome> =>
  TestBed.inject(SyncSessionValidationService).withSession(() =>
    TestBed.inject(OperationLogSyncService).downloadRemoteOps(device.client, {
      isNeverSynced,
      keepDecryptedPrefix: true,
    }),
  );

interface FreshDelivery {
  response: Awaited<ReturnType<FuzzDevice['client']['downloadOps']>>;
  outcome: DownloadOutcome | string;
  restoreStatus: OperationLogEntry['applicationStatus'];
  reducerFailures: string[];
}

export const fetchFresh = async (
  device: FuzzDevice,
  restoreOp: Operation,
): Promise<FreshDelivery> => {
  const fetch = spyOn(device.client, 'downloadOps').and.callThrough();
  const apply = spyOn(
    TestBed.inject(OperationApplierService),
    'applyOperations',
  ).and.callThrough();
  const outcome = await download(device).catch((error: unknown) => {
    if (!(error instanceof IncompleteRemoteOperationsError)) throw error;
    return error.message;
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.calls.mostRecent().args[0]).toBe(0);
  const response = await fetch.calls.mostRecent().returnValue;
  expect(response.hasMore).toBeFalse();
  expect(apply).toHaveBeenCalledTimes(1);
  const applied = apply.calls.mostRecent();
  expect(applied.args[0].map(({ id }) => id)).toEqual(
    response.ops.map(({ op }) => op.id),
  );
  const restoreRow = response.ops.find(({ op }) => op.id === restoreOp.id);
  expect(restoreRow?.op.payload).toEqual(wirePayload(restoreOp.payload));
  const entry = await log().getOpById(restoreOp.id);
  if (entry) {
    expect(entry.op.payload).toEqual(wirePayload(restoreOp.payload));
    expect(entry.source).toBe('remote');
  }
  const { reducerFailures } = await applied.returnValue;
  return {
    response,
    outcome,
    restoreStatus: entry?.applicationStatus,
    reducerFailures: reducerFailures?.map(({ error }) => error.message) ?? [],
  };
};
