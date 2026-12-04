import { journalAppend } from './journal-capture-append';
import { JournalAppendTracker } from './journal-append-tracker';
import type { Operation } from '../op-log/core/operation.types';

describe('journalCaptureAppend', () => {
  it('uses the sequence returned by a single append', async () => {
    const tracker = new JournalAppendTracker();
    const action = { type: 'test' };
    const reservation = tracker.reserve(action);
    const append = jasmine.createSpy().and.resolveTo({ appended: true, seq: 42 });
    expect(
      await journalAppend(
        tracker,
        action,
        { id: 'op', clientId: 'client' } as Operation,
        append,
      ),
    ).toBeTrue();
    tracker.release(action);
    expect(await reservation.result).toEqual({
      state: 'committed',
      opId: 'op',
      clientId: 'client',
      seq: 42,
    });
    expect(append).toHaveBeenCalledTimes(1);
  });

  it('leaves an ambiguous failure unknown without retrying', async () => {
    const tracker = new JournalAppendTracker();
    const action = { type: 'test' };
    const reservation = tracker.reserve(action);
    const append = jasmine.createSpy().and.rejectWith(new Error('uncertain'));
    await expectAsync(
      journalAppend(
        tracker,
        action,
        { id: 'op', clientId: 'client' } as Operation,
        append,
      ),
    ).toBeRejected();
    tracker.release(action);
    expect(await reservation.result).toEqual({ state: 'unknown' });
    expect(append).toHaveBeenCalledTimes(1);
  });
});
