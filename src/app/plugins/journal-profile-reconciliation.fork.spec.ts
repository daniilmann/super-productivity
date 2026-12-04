import type {
  JournalCaptureRequestV1,
  JournalCommittedValueV1,
  JournalProfileBindingV1,
} from '../../../packages/plugin-api/src/journal-profile';
import {
  createJournalCaptureV1,
  JournalCapturePorts,
  JournalCaptureV1,
} from './journal-profile-capture';

const BINDING = 'journal-test-document' as JournalProfileBindingV1;
const VER = 'b6db904f-8ca6-41f3-914a-ecf117ed5fdc';
const REQUEST: JournalCaptureRequestV1 = {
  requestId: '44f46377-f7f2-4c0a-b6d3-68e114038b80',
  key: 'journal-entry:70ad7bc1-4044-4f8e-a5c6-ab2706a93084',
  ver: VER,
  value: JSON.stringify({
    at: 1796112000000,
    createdAt: 1796112000000,
    kind: 'journal-entry',
    text: 'Запись дня',
    v: 2,
    ver: VER,
  }),
  base: 'absent',
  expectedWipe: 'absent',
  forceSync: true,
};
const EXACT = { state: 'value', ver: VER, value: REQUEST.value } as const;
const UNKNOWN = { state: 'unknown' } as const;
const REJECTED = { state: 'rejected', code: 'capture-rejected' } as const;

interface Fixture {
  host: JournalCaptureV1;
  append: jasmine.Spy<JournalCapturePorts['append']>;
  triggerSync: jasmine.Spy<JournalCapturePorts['triggerSync']>;
  proveOutcome: jasmine.Spy<NonNullable<JournalCapturePorts['proveOutcome']>>;
  readCommitted: jasmine.Spy<JournalCapturePorts['readCommitted']>;
  readDeliveryReceipt: jasmine.Spy<JournalCapturePorts['readDeliveryReceipt']>;
}

const setup = (current: JournalCommittedValueV1, wipe: string | null): Fixture => {
  const append = jasmine
    .createSpy<JournalCapturePorts['append']>('append')
    .and.resolveTo('unknown');
  const triggerSync =
    jasmine.createSpy<JournalCapturePorts['triggerSync']>('trigger sync');
  const proveOutcome = jasmine
    .createSpy<NonNullable<JournalCapturePorts['proveOutcome']>>('prove outcome')
    .and.resolveTo('unknown');
  const readCommitted = jasmine
    .createSpy<JournalCapturePorts['readCommitted']>('read committed')
    .and.resolveTo({ current, wipe });
  const readDeliveryReceipt = jasmine
    .createSpy<JournalCapturePorts['readDeliveryReceipt']>('read receipt')
    .and.resolveTo({ sync: 'ok', receipt: UNKNOWN });
  const ports = {
    isCaptureReady: () => true,
    readCommitted,
    append,
    triggerSync,
    proveOutcome,
    readDeliveryReceipt,
  };
  return {
    host: createJournalCaptureV1(ports),
    append,
    triggerSync,
    proveOutcome,
    readCommitted,
    readDeliveryReceipt,
  };
};

describe('journal capture evidence', () => {
  it('keeps unread current data or an unread wipe unknown with no effects', async () => {
    for (const [current, wipe] of [
      [{ state: 'unread' }, 'absent'],
      [{ state: 'absent' }, null],
      [{ ...EXACT, value: '{}' }, 'absent'],
    ] as const) {
      const { host, append, triggerSync } = setup(current, wipe);
      expect(await host.captureJournalWrite(BINDING, REQUEST)).toEqual(UNKNOWN);
      expect((await host.getJournalCaptureState(BINDING, REQUEST)).capture).toEqual(
        UNKNOWN,
      );
      expect(append).not.toHaveBeenCalled();
      expect(triggerSync).not.toHaveBeenCalled();
    }
  });

  it('requires explicit proof of another operation for the exact value', async () => {
    const { host, proveOutcome, append, triggerSync } = setup(EXACT, 'absent');
    expect(await host.captureJournalWrite(BINDING, REQUEST)).toEqual(UNKNOWN);
    proveOutcome.and.resolveTo('foreign');
    expect((await host.getJournalCaptureState(BINDING, REQUEST)).capture).toEqual(
      REJECTED,
    );
    expect(await host.captureJournalWrite(BINDING, REQUEST)).toEqual(REJECTED);
    expect((await host.getJournalSaveReceipt(BINDING, REQUEST)).receipt).toEqual(UNKNOWN);
    expect(append).not.toHaveBeenCalled();
    expect(triggerSync).not.toHaveBeenCalled();
  });

  it('keeps the original address when a dispatched append is proved later', async () => {
    const {
      host,
      proveOutcome,
      append,
      triggerSync,
      readCommitted,
      readDeliveryReceipt,
    } = setup({ state: 'absent' }, 'absent');
    expect(await host.captureJournalWrite(BINDING, REQUEST)).toEqual(UNKNOWN);
    readCommitted.and.resolveTo({ current: EXACT, wipe: 'absent' });
    proveOutcome.and.resolveTo('committed');
    const retry = { ...REQUEST, requestId: '7978d80d-17d2-48aa-bbc1-b9766558dcc3' };
    expect(await host.captureJournalWrite(BINDING, retry)).toEqual({
      state: 'committed',
      transferred: 0,
    });
    await host.getJournalSaveReceipt(BINDING, retry);
    expect(readDeliveryReceipt).toHaveBeenCalledOnceWith(BINDING, {
      requestId: REQUEST.requestId,
      key: REQUEST.key,
      ver: REQUEST.ver,
    });
    expect(append).toHaveBeenCalledTimes(1);
    expect(triggerSync).not.toHaveBeenCalled();
  });
});
