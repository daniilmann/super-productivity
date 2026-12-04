import { TestBed } from '@angular/core/testing';
import type { WeeklyTaskSaveState } from '@super-productivity/plugin-api';
import type { TaskState } from '../features/tasks/task.model';
import { extractFullStateFromPayload } from '../op-log/core/operation.types';
import { OperationLogSyncService } from '../op-log/sync/operation-log-sync.service';
import {
  SyncFuzzHarness,
  type FuzzDevice,
} from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import {
  acceptWeeklyWrites,
  connectLoopbackSuperSync,
  decodeSnapshot,
  readAcceptedSnapshot,
  synchronizeInitialTasks,
  uploadLog,
} from './weekly-active-upload.fixture.spec';
import { withWeeklyDocument } from './weekly-archive-reopen-document.fixture.spec';

type Writes = Awaited<ReturnType<typeof acceptWeeklyWrites>>;
type SnapshotUpload = {
  writes: Writes;
  uploadOps: jasmine.Spy<FuzzDevice['client']['uploadOps']>;
  uploadSnapshot: jasmine.Spy<FuzzDevice['client']['uploadSnapshot']>;
};

type AcceptedSnapshot = {
  payload: unknown;
  key: string | undefined;
  opId: string;
  serverSeq: number;
};

const expectSnapshotResults = (payload: unknown, writes: Writes, phase: string): void => {
  const { task } = extractFullStateFromPayload(payload) as {
    task: Pick<TaskState, 'ids' | 'entities'>;
  };
  const plan = writes.plan.outcome;
  const priority = writes.priority.outcome;
  if (plan.kind !== 'plan' || priority.kind !== 'setPriority') {
    throw new Error('Expected the accepted plan and priority outcomes');
  }
  expect(task.ids).withContext(phase).toContain(plan.taskId);
  expect(task.ids).withContext(phase).toContain(priority.taskId);
  const planned = task.entities[plan.taskId];
  const prioritized = task.entities[priority.taskId];
  if (!planned || !prioritized) throw new Error(`Missing active task in ${phase}`);

  // Compare transported task fields. Optional native dates can be omitted on
  // the wire, and local-only settings in the full state are normalized.
  expect({
    isDone: planned.isDone,
    doneOn: planned.doneOn ?? null,
    wontDoOn: planned.wontDoOn ?? null,
    weeklyPlanning: planned.weeklyPlanning,
  })
    .withContext(phase)
    .toEqual(plan.fields);
  expect(prioritized.priority).withContext(phase).toBe(1);
  expect(prioritized.priority).withContext(phase).toBe(priority.fields.priority);
  expect(prioritized.weeklyFieldOrigins?.priority)
    .withContext(phase)
    .toEqual(priority.fields.weeklyFieldOrigins.priority);
};

const expectSaved = (
  writes: Writes,
  route: string,
  snapshot?: Pick<AcceptedSnapshot, 'opId' | 'serverSeq'>,
): Promise<WeeklyTaskSaveState[]> =>
  withWeeklyDocument(async (api) => {
    const originals = [writes.plan, writes.priority];
    const evidence = await Promise.all(
      originals.map(async ({ entry, ref, outcome }) => {
        const row = await uploadLog().getOpById(ref.opId);
        const proof = await uploadLog().readWeeklyExactUpload(ref.opId);
        expect(row?.op).toEqual(entry.op);
        expect(row?.seq).toBe(entry.seq);
        expect(row?.syncedAt).toBeGreaterThan(0);
        if (proof) {
          expect(proof).toEqual(
            jasmine.objectContaining({
              opId: ref.opId,
              seq: entry.seq,
              clientId: entry.op.clientId,
              ...(snapshot && { snapshot }),
            }),
          );
        }
        return { kind: outcome.kind, syncedAt: row?.syncedAt, proof };
      }),
    );
    const states = await Promise.all(
      originals.map(({ ref }) => api.getWeeklyTaskSaveState(ref)),
    );
    expect(states)
      .withContext(`${route}: ${JSON.stringify({ evidence, states })}`)
      .toEqual(
        originals.map(({ ref }, index) =>
          jasmine.objectContaining({
            state: 'saved',
            sync: 'ok',
            resultId: ref.resultId,
            savedAt: evidence[index].proof?.confirmedAt ?? jasmine.any(Number),
          }),
        ),
      );
    return states;
  });

describe('active weekly receipts at SuperSync upload', () => {
  let harness: SyncFuzzHarness;
  let author: FuzzDevice;
  let connection: Awaited<ReturnType<typeof connectLoopbackSuperSync>>;

  beforeEach(async () => {
    harness = await SyncFuzzHarness.create();
    author = await harness.addDevice('WeeklyActiveUpload');
    connection = await connectLoopbackSuperSync(author);
    await synchronizeInitialTasks(harness, author);
  });

  afterEach(async () => {
    for (const device of harness.devices) device.db.close();
    SyncFuzzHarness.dispose();
    await connection?.dispose();
    connection = undefined;
  });

  const prepareSnapshot = async (): Promise<SnapshotUpload> => {
    // The harness defers immediate upload. Both commands stay pending until
    // this case runs the same coordinator that Force Upload delegates to.
    const uploadOps = spyOn(author.client, 'uploadOps').and.callThrough();
    const uploadSnapshot = spyOn(author.client, 'uploadSnapshot').and.callThrough();
    const writes = await harness.as(author, () => acceptWeeklyWrites(author));
    expect(uploadOps).not.toHaveBeenCalled();
    expect(uploadSnapshot).not.toHaveBeenCalled();

    return { writes, uploadOps, uploadSnapshot };
  };

  const forceSnapshot = ({
    writes,
    uploadOps,
    uploadSnapshot,
  }: SnapshotUpload): Promise<AcceptedSnapshot> =>
    harness.as(author, async () => {
      const previousServerSeq = await author.client.getLastServerSeq();
      const status = await TestBed.inject(OperationLogSyncService).forceUploadLocalState(
        author.client,
      );
      expect(status).toEqual({ hasUnresolvedOps: false });
      expect(await uploadLog().getUnsynced()).toEqual([]);
      expect(uploadOps).not.toHaveBeenCalled();

      const calls = uploadSnapshot.calls.all();
      expect(calls).toHaveSize(1);
      const call = calls.at(0);
      if (!call) throw new Error('Force Upload did not send a snapshot');
      const [payload, clientId, reason, , , encrypted, opId, cleanSlate, opType, source] =
        call.args;
      const key = await connection?.provider.getEncryptKey();
      expect({ clientId, reason, encrypted, cleanSlate, opType, source }).toEqual({
        clientId: author.clientId,
        reason: 'initial',
        encrypted: connection !== undefined,
        cleanSlate: true,
        opType: 'SYNC_IMPORT',
        source: 'FORCE_UPLOAD',
      });
      expectSnapshotResults(await decodeSnapshot(payload, key), writes, 'sent snapshot');

      const { accepted, serverSeq } = await call.returnValue;
      expect(accepted).toBeTrue();
      if (!serverSeq) throw new Error('The snapshot response did not contain serverSeq');
      expect(Number.isSafeInteger(serverSeq)).toBeTrue();
      expect(serverSeq).toBeGreaterThan(previousServerSeq);
      if (!opId) throw new Error('Force Upload did not send its operation ID');
      const snapshotEntry = await uploadLog().getOpById(opId);
      expect(snapshotEntry?.seq).toBeGreaterThan(writes.priority.entry.seq);
      expect(snapshotEntry?.syncedAt).toBeGreaterThan(0);
      return { payload, key, opId, serverSeq };
    });

  const expectStoredSnapshot = async (
    { payload, key, opId, serverSeq }: AcceptedSnapshot,
    writes: Writes,
  ): Promise<void> => {
    await harness.as(author, async () => {
      const stored = await readAcceptedSnapshot(author, opId, serverSeq);
      if (key) expect(stored).toBe(payload);
      expectSnapshotResults(
        await decodeSnapshot(stored, key),
        writes,
        'accepted snapshot',
      );
    });
  };

  it('reports both original writes saved after Force Upload accepts their snapshot', async () => {
    const upload = await prepareSnapshot();
    const snapshot = await forceSnapshot(upload);
    await expectStoredSnapshot(snapshot, upload.writes);
    const route = `Force Upload → snapshot serverSeq=${String(snapshot.serverSeq)}`;
    const identity = { opId: snapshot.opId, serverSeq: snapshot.serverSeq };
    const saved = await harness.as(author, () =>
      expectSaved(upload.writes, route, identity),
    );
    expect(await harness.sync(author)).toBeTrue();
    const reread = await harness.as(author, () =>
      expectSaved(upload.writes, 'ordinary sync after saved', identity),
    );
    expect(reread).toEqual(saved);
    expect(upload.uploadOps).not.toHaveBeenCalled();
    expect(upload.uploadSnapshot).toHaveBeenCalledTimes(1);
  });

  it('keeps both receipts unknown after the accepted snapshot read fails and the next sync', async () => {
    const upload = await prepareSnapshot();
    const download = author.client.downloadOps.bind(author.client);
    const refused: Parameters<typeof download>[] = [];
    const read = spyOn(author.client, 'downloadOps').and.callFake(async (...args) => {
      const sent = upload.uploadSnapshot.calls.all().at(-1);
      if (sent && refused.length === 0) {
        const { accepted, serverSeq } = await sent.returnValue;
        if (
          accepted &&
          serverSeq &&
          args[0] === serverSeq - 1 &&
          args[1] === undefined &&
          args[2] === 1
        ) {
          refused.push(args);
          throw new TypeError('Failed to fetch');
        }
      }
      return download(...args);
    });

    const snapshot = await forceSnapshot(upload);
    expect(refused).toEqual([[snapshot.serverSeq - 1, undefined, 1]]);
    const readStates = (): Promise<WeeklyTaskSaveState[]> =>
      harness.as(author, () =>
        withWeeklyDocument((api) =>
          Promise.all(
            [upload.writes.plan, upload.writes.priority].map(({ ref }) =>
              api.getWeeklyTaskSaveState(ref),
            ),
          ),
        ),
      );
    expect(await readStates()).toEqual([
      { state: 'unknown', sync: 'ok' },
      { state: 'unknown', sync: 'ok' },
    ]);
    const nextReadIndex = read.calls.count();
    expect(await harness.sync(author))
      .withContext(JSON.stringify(harness.events))
      .toBeTrue();
    const retryReads = read.calls.allArgs().slice(nextReadIndex);
    expect(retryReads.length).toBeGreaterThan(0);
    expect(upload.uploadOps).not.toHaveBeenCalled();
    expect(upload.uploadSnapshot).toHaveBeenCalledTimes(1);
    await harness.as(author, async () => {
      const localSnapshot = await uploadLog().getOpById(snapshot.opId);
      if (!localSnapshot) throw new Error('Expected the original local snapshot row');
      expect(await uploadLog().getOpsAfterSeq(localSnapshot.seq)).toEqual([]);
    });
    expect(await readStates()).toEqual([
      { state: 'unknown', sync: 'ok' },
      { state: 'unknown', sync: 'ok' },
    ]);
    // Independent wire check after the sync. It doesn't apply or
    // acknowledge anything on the author.
    await expectStoredSnapshot(snapshot, upload.writes);
  });

  it('reports both original writes saved after direct OPS upload', async () => {
    const uploadOps = spyOn(author.client, 'uploadOps').and.callThrough();
    const uploadSnapshot = spyOn(author.client, 'uploadSnapshot').and.callThrough();
    const writes = await harness.as(author, () => acceptWeeklyWrites(author));
    const ids = [writes.plan.ref.opId, writes.priority.ref.opId];
    const previousServerSeq = await author.client.getLastServerSeq();

    expect(await harness.sync(author))
      .withContext(JSON.stringify(harness.events))
      .toBeTrue();
    expect(uploadSnapshot).not.toHaveBeenCalled();
    const calls = uploadOps.calls.all();
    expect(calls.flatMap(({ args: [ops] }) => ops.map(({ id }) => id))).toEqual(ids);
    const replies = await Promise.all(calls.map(({ returnValue }) => returnValue));
    const { ops } = await author.client.downloadOps(previousServerSeq);
    expect(ops.map(({ op }) => op.id)).toEqual(ids);
    expect(replies.flatMap(({ results }) => results)).toEqual(
      ops.map(({ op, serverSeq }) => {
        expect(serverSeq).toBeGreaterThan(previousServerSeq);
        return jasmine.objectContaining({ accepted: true, opId: op.id, serverSeq });
      }),
    );

    await harness.as(author, () => expectSaved(writes, 'direct OPS upload'));
  });
});
