import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { INBOX_PROJECT } from '../features/project/project.const';
import { selectProjectFeatureState } from '../features/project/store/project.selectors';
import { addSection } from '../features/section/store/section.actions';
import { selectSectionFeatureState } from '../features/section/store/section.selectors';
import { addSubTask, moveSubTask } from '../features/tasks/store/task.actions';
import { readWeeklyCommandReceipt } from '../features/tasks/weekly-planning/weekly-command-receipt';
import {
  assertWeeklyRestoreOperation,
  restoreIdentity,
} from '../features/tasks/weekly-planning/weekly-restore-outcome';
import { WorkContextType } from '../features/work-context/work-context.model';
import {
  extractActionPayload,
  extractFullStateFromPayload,
} from '../op-log/core/operation.types';
import type { AppDataComplete } from '../op-log/model/model-config';
import { OperationLogSyncService } from '../op-log/sync/operation-log-sync.service';
import { archive } from '../op-log/testing/integration/weekly-restore-replay.fixture.spec';
import {
  connectLoopbackSuperSync,
  decodeSnapshot,
  readAcceptedSnapshot,
} from './weekly-active-upload.fixture.spec';
import {
  active,
  archives,
  childId,
  expectTree,
  log,
  originalRestore,
  restore,
  rootId,
  task,
  useArchiveRestoreHarness,
} from './weekly-archive-cold-restore.fixture.spec';
import { withWeeklyDocument } from './weekly-archive-reopen-document.fixture.spec';

const projectId = INBOX_PROJECT.id;
const sectionId = 'snapshot-section';
const sectionOrder = ['section-second', 'section-first'];
const unrelatedYoung = task('unrelated-young', { isDone: true });
const unrelatedOld = task('unrelated-old', { isDone: true });

type SnapshotParts = Pick<
  AppDataComplete,
  'task' | 'project' | 'section' | 'archiveYoung' | 'archiveOld'
>;

type Tasks = AppDataComplete['task'];
type Tree = {
  ids: Tasks['ids'];
  root: Tasks['entities'][string];
  child: Tasks['entities'][string];
};
type Placement = {
  projectId: string;
  taskIds: string[];
  backlogTaskIds: string[];
  sectionId: string;
  sectionProjectId: string;
  sectionTaskIds: string[];
};
type OriginalRestore = {
  ref: Awaited<ReturnType<typeof restore>>['ref'];
  original: Awaited<ReturnType<typeof originalRestore>>;
  tree: Tree;
  restoredPlacement: Placement;
};

const taskTree = ({ ids, entities }: Tasks): Tree => ({
  ids,
  root: entities[rootId],
  child: entities[childId],
});

const placement = ({
  project,
  section,
}: Pick<SnapshotParts, 'project' | 'section'>): Placement => {
  const inbox = project.entities[projectId];
  const sectionEntry = section.entities[sectionId];
  if (!inbox || !sectionEntry)
    throw new Error('Expected the original project and section');
  return {
    projectId: inbox.id,
    taskIds: inbox.taskIds,
    backlogTaskIds: inbox.backlogTaskIds,
    sectionId: sectionEntry.id,
    sectionProjectId: sectionEntry.contextId,
    sectionTaskIds: sectionEntry.taskIds,
  };
};

const localPlacement = (): Placement => {
  const store = TestBed.inject(Store);
  return placement({
    project: store.selectSignal(selectProjectFeatureState)(),
    section: store.selectSignal(selectSectionFeatureState)(),
  });
};

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;

describe('ordinary task actions and snapshot upload', () => {
  const fixture = useArchiveRestoreHarness();

  it('syncs an ordinary reparent without leaving the child under its old parent', async () => {
    const { harness, author, start, addRoot } = fixture;
    const reader = await start('ReparentReader');
    const destination = 'new-parent';
    await harness.as(author, async () => {
      await addRoot(task(rootId));
      await addRoot(task(destination));
      await harness.dispatch(
        addSubTask({ task: task(childId, { parentId: rootId }), parentId: rootId }),
      );
    });
    expect(await harness.sync(author)).toBeTrue();
    expect(await harness.sync(reader)).toBeTrue();
    await harness.as(author, () =>
      harness.dispatch(
        moveSubTask({
          taskId: childId,
          srcTaskId: rootId,
          targetTaskId: destination,
          afterTaskId: null,
        }),
      ),
    );
    expect(await harness.sync(author)).toBeTrue();
    expect(await harness.sync(reader)).toBeTrue();
    for (const device of [author, reader]) {
      await harness.as(device, () => {
        const { entities } = active();
        expect(entities[rootId]?.subTaskIds).toEqual([]);
        expect(entities[destination]?.subTaskIds).toEqual([childId]);
        expect(entities[childId]?.parentId).toBe(destination);
        return Promise.resolve();
      });
    }
  }, 20_000);

  describe('ordinary archived tree', () => {
    let connection: Awaited<ReturnType<typeof connectLoopbackSuperSync>>;

    beforeEach(async () => {
      const { harness, author, addRoot } = fixture;
      connection = await connectLoopbackSuperSync(author);
      await harness.as(author, async () => {
        for (const id of sectionOrder) await addRoot(task(id));
        await harness.dispatch(
          addSection({
            section: {
              id: sectionId,
              title: sectionId,
              contextId: projectId,
              contextType: WorkContextType.PROJECT,
              taskIds: sectionOrder,
            },
          }),
        );
      });
      expect(await harness.sync(author)).toBeTrue();
    });

    afterEach(async () => {
      await connection?.dispose();
      connection = undefined;
    });

    const prepareRestore = async (): Promise<OriginalRestore> => {
      await fixture.seedSplitTree(false);
      const young = await archives().loadArchiveYoung();
      const old = await archives().loadArchiveOld();
      const root = young?.task.entities[rootId];
      const child = old?.task.entities[childId];
      if (!root || !child) throw new Error('Expected the original split archived tree');
      await archives().saveArchivesAtomic(
        archive(root, unrelatedYoung),
        archive(child, unrelatedOld),
      );
      const before = localPlacement();
      expect(before.sectionTaskIds).toEqual(sectionOrder);
      const seq = await log().getLastSeq();
      const { ref } = await restore();
      const original = await originalRestore(seq);
      const payload = extractActionPayload(original.op.payload);
      const outcome = assertWeeklyRestoreOperation(
        original.op.actionType,
        payload,
        original.op,
      );
      if (!outcome) throw new Error('Expected the outcome of the accepted restore');
      expect(original.op.id).toBe(ref.opId);
      expect(readWeeklyCommandReceipt(payload['weeklyCommandReceipt'])?.resultId).toBe(
        ref.resultId,
      );
      const revision = restoreIdentity(outcome);
      expect(revision).toEqual({
        opId: ref.opId,
        clientId: fixture.author.clientId,
        acceptedAtUtc: original.op.timestamp,
      });
      expect(await log().getUnsynced()).toEqual([original]);
      await expectTree('original local restore');
      const tree = taskTree(active());
      expect(tree.root?.projectId).toBe(projectId);
      expect(tree.child?.projectId).toBe(projectId);
      expect(tree.root?.weeklyPlanning?.revision).toEqual(
        outcome.participants.find(({ task: planned }) => planned.id === rootId)?.task
          .weeklyPlanning?.revision,
      );
      const restoredPlacement = { ...before, taskIds: [...before.taskIds, rootId] };
      expect(localPlacement()).toEqual(restoredPlacement);
      expect(await archives().loadArchiveYoung()).toEqual(archive(unrelatedYoung));
      expect(await archives().loadArchiveOld()).toEqual(archive(unrelatedOld));
      return { ref, original, tree, restoredPlacement };
    };

    const expectReceipt = async (
      { ref, original }: OriginalRestore,
      route: string,
      snapshot?: { opId: string; serverSeq: number },
    ): Promise<void> => {
      const row = await log().getOpById(ref.opId);
      expect(row?.op).toEqual(original.op);
      expect(row?.seq).toBe(original.seq);
      expect(row?.syncedAt).toBeGreaterThan(0);
      const proof = await log().readWeeklyExactUpload(ref.opId);
      if (proof) {
        expect(proof).toEqual(
          jasmine.objectContaining({
            opId: ref.opId,
            clientId: fixture.author.clientId,
            seq: original.seq,
            ...(snapshot && { snapshot }),
          }),
        );
      }
      const receipt = await withWeeklyDocument((api) => api.getWeeklyTaskSaveState(ref));
      expect(receipt)
        .withContext(
          `${route}: original restore syncedAt=${String(row?.syncedAt)}, exact proof=${JSON.stringify(proof)}, receipt=${JSON.stringify(receipt)}`,
        )
        .toEqual({
          state: 'saved',
          sync: 'ok',
          resultId: ref.resultId,
          savedAt: proof?.confirmedAt ?? jasmine.any(Number),
        });
    };

    it('saves the original restore after a full snapshot upload ACK', async () => {
      const { harness, author } = fixture;
      const upload = spyOn(author.client, 'uploadSnapshot').and.callThrough();
      const regular = spyOn(author.client, 'uploadOps').and.callThrough();
      await harness.as(author, async () => {
        const restored = await prepareRestore();
        const previousServerSeq = await author.client.getLastServerSeq();
        expect(
          await TestBed.inject(OperationLogSyncService).forceUploadLocalState(
            author.client,
          ),
        ).toEqual({ hasUnresolvedOps: false });
        expect(upload).toHaveBeenCalledTimes(1);
        const sent = upload.calls.all().at(0);
        if (!sent) throw new Error('Force Upload did not send a snapshot');
        const [payload, clientId, , , , , opId] = sent.args;
        if (!opId) throw new Error('Force Upload did not send its operation ID');
        expect(clientId).toBe(author.clientId);
        expect(opId).not.toBe(restored.ref.opId);
        const { accepted, serverSeq } = await sent.returnValue;
        expect(accepted).toBeTrue();
        if (!serverSeq) throw new Error('Expected the snapshot ACK serverSeq');
        expect(Number.isSafeInteger(serverSeq)).toBeTrue();
        expect(serverSeq).toBeGreaterThan(previousServerSeq);
        const stored = await readAcceptedSnapshot(author, opId, serverSeq);
        const key = await connection?.provider.getEncryptKey();
        if (key) expect(stored).toBe(payload);
        for (const [phase, body] of [
          ['sent', payload],
          ['stored', stored],
        ] as const) {
          const parts = extractFullStateFromPayload(
            await decodeSnapshot(body, key),
          ) as SnapshotParts;
          expect<unknown>(taskTree(parts.task))
            .withContext(phase)
            .toEqual(json(restored.tree));
          expect(placement(parts)).withContext(phase).toEqual(restored.restoredPlacement);
          expect<unknown>(parts.archiveYoung)
            .withContext(phase)
            .toEqual(json(archive(unrelatedYoung)));
          expect<unknown>(parts.archiveOld)
            .withContext(phase)
            .toEqual(json(archive(unrelatedOld)));
        }
        expect(regular).not.toHaveBeenCalled();
        expect((await log().getOpById(opId))?.syncedAt).toBeGreaterThan(0);
        await expectReceipt(
          restored,
          `full snapshot ACK serverSeq=${String(serverSeq)}`,
          {
            opId,
            serverSeq,
          },
        );
      });
    }, 20_000);

    it('saves the same ordinary restore after direct OPS upload', async () => {
      const { harness, author } = fixture;
      const regular = spyOn(author.client, 'uploadOps').and.callThrough();
      const upload = spyOn(author.client, 'uploadSnapshot').and.callThrough();
      const restored = await harness.as(author, prepareRestore);
      const previousServerSeq = await author.client.getLastServerSeq();
      expect(await harness.sync(author))
        .withContext(JSON.stringify(harness.events))
        .toBeTrue();
      expect(upload).not.toHaveBeenCalled();
      expect(regular.calls.allArgs().flatMap(([ops]) => ops.map(({ id }) => id))).toEqual(
        [restored.ref.opId],
      );
      const { ops } = await author.client.downloadOps(previousServerSeq);
      const accepted = ops.at(0);
      if (!accepted) throw new Error('Expected the accepted restore in OPS');
      expect(ops).toHaveSize(1);
      expect(accepted.op.id).toBe(restored.ref.opId);
      const replies = await Promise.all(
        regular.calls.all().map(({ returnValue }) => returnValue),
      );
      expect(replies.flatMap(({ results }) => results)).toEqual([
        jasmine.objectContaining({
          accepted: true,
          opId: restored.ref.opId,
          serverSeq: accepted.serverSeq,
        }),
      ]);
      await harness.as(author, async () => {
        expect(taskTree(active())).toEqual(restored.tree);
        expect(localPlacement()).toEqual(restored.restoredPlacement);
        expect(await archives().loadArchiveYoung()).toEqual(archive(unrelatedYoung));
        expect(await archives().loadArchiveOld()).toEqual(archive(unrelatedOld));
        await expectReceipt(restored, 'direct OPS ACK');
      });
    }, 20_000);
  });
});
