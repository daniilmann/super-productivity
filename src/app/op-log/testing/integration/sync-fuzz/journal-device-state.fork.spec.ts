import { TestBed } from '@angular/core/testing';
import {
  JournalAppendReservation,
  JournalAppendTracker,
} from '../../../../plugins/journal-append-tracker';
import { upsertPluginUserData } from '../../../../plugins/store/plugin.actions';
import { OperationLogStoreService } from '../../../persistence/operation-log-store.service';
import { FuzzDevice, SyncFuzzHarness } from './sync-fuzz-harness';

describe('SyncFuzz journal appends', () => {
  afterEach(() => {
    SyncFuzzHarness.dispose();
  });

  it('keeps pending appends per device and drops them on restart', async () => {
    const harness = await SyncFuzzHarness.create();
    const a = await harness.addDevice('A');
    const b = await harness.addDevice('B');
    const tracker = TestBed.inject(JournalAppendTracker);
    const action = upsertPluginUserData({
      pluginUserData: { id: 'journal-fuzz-entry', data: 'synthetic entry' },
    });
    const reserve = (device: FuzzDevice): Promise<JournalAppendReservation> =>
      harness.as(device, () => Promise.resolve(tracker.reserve(action)));

    const originalA = await reserve(a);
    const originalB = await reserve(b);
    expect(originalA).not.toBe(originalB);
    expect(await reserve(a)).toBe(originalA);

    await harness.restart(a);
    const restartedA = await reserve(a);
    expect(restartedA).not.toBe(originalA);
    expect(restartedA).not.toBe(originalB);
    expect(await reserve(b)).toBe(originalB);

    const entry = await harness.as(b, async () => {
      await harness.dispatch(action);
      return (await TestBed.inject(OperationLogStoreService).getUnsynced()).at(0);
    });
    if (!entry) throw new Error('Expected a durable journal append on device B');
    await expectAsync(originalB.result).toBeResolvedTo({
      state: 'committed',
      opId: entry.op.id,
      clientId: b.clientId,
      seq: entry.seq,
    });
    expect(await reserve(a)).toBe(restartedA);
  }, 60_000);
});
