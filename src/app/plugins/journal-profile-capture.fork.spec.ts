import type {
  JournalCaptureAddressV1,
  JournalCaptureRequestV1,
  JournalCommittedValueV1,
  JournalExecutorApiV1,
  JournalProfileBindingV1,
  JournalReceiptV1,
  JournalViewApiV1,
} from '../../../packages/plugin-api/src/journal-profile';
import { createJournalCaptureV1 } from './journal-profile-capture';

type AppendResult = 'committed' | 'rejected' | 'unknown';
type DeliveryReceipt = Pick<JournalReceiptV1, 'sync' | 'receipt'>;

interface JournalCapturePorts {
  isCaptureReady(binding: JournalProfileBindingV1): boolean;
  // Read the confirmed value and wipe together. A null wipe means unread.
  readCommitted(
    binding: JournalProfileBindingV1,
    key: string,
  ): Promise<{ current: JournalCommittedValueV1; wipe: string | null }>;
  append(
    binding: JournalProfileBindingV1,
    request: Readonly<JournalCaptureRequestV1>,
  ): Promise<AppendResult>;
  triggerSync(binding: JournalProfileBindingV1): void;
  // Read delivery evidence for the append identified by this binding and address.
  readDeliveryReceipt(
    binding: JournalProfileBindingV1,
    address: JournalCaptureAddressV1,
  ): Promise<DeliveryReceipt>;
}

type JournalCaptureV1 = Pick<JournalExecutorApiV1, 'captureJournalWrite'> &
  Pick<JournalViewApiV1, 'getJournalCaptureState' | 'getJournalSaveReceipt'>;

type SavedReceipt = Extract<JournalReceiptV1['receipt'], { state: 'saved' }>;
type CaptureFixture = {
  host: JournalCaptureV1;
  appendStarted: Promise<void>;
  append: jasmine.Spy<JournalCapturePorts['append']>;
  triggerSync: jasmine.Spy<JournalCapturePorts['triggerSync']>;
  confirmDelivery: (receipt: SavedReceipt) => void;
};

const BINDING = 'registered-journal-instance' as JournalProfileBindingV1;
const ADDRESS: JournalCaptureAddressV1 = {
  requestId: '4c77a46d-5e95-450b-8585-51b0b9a91a24',
  key: 'journal-entry:70ad7bc1-4044-4f8e-a5c6-ab2706a93084',
  ver: 'b6db904f-8ca6-41f3-914a-ecf117ed5fdc',
};
const PREVIOUS_VER = '4ac357fa-922f-404a-92e0-7da65ad51f99';
const WIPE_VER = 'd401a18e-4169-4bf8-a206-55da12d9b21a';
const CREATED_AT = 1796112000000;

const entry = (ver: string, at: number, text: string): string =>
  JSON.stringify({ at, createdAt: CREATED_AT, kind: 'journal-entry', text, v: 2, ver });

const REQUEST: JournalCaptureRequestV1 = {
  ...ADDRESS,
  base: 'absent',
  value: entry(ADDRESS.ver, CREATED_AT + 1000, 'Запись дня'),
  expectedWipe: 'absent',
  forceSync: true,
};
const PREVIOUS: JournalCommittedValueV1 = {
  state: 'value',
  ver: PREVIOUS_VER,
  value: entry(PREVIOUS_VER, CREATED_AT, 'Предыдущая запись'),
};
const NO_RECEIPT: DeliveryReceipt = { sync: 'ok', receipt: { state: 'unknown' } };

const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};

const setup = ({
  current = { state: 'absent' },
  wipe = 'absent',
  appendResult = Promise.resolve<AppendResult>('committed'),
}: {
  current?: JournalCommittedValueV1;
  wipe?: string;
  appendResult?: Promise<AppendResult>;
} = {}): CaptureFixture => {
  const registeredBindings = new Set([BINDING]);
  const committed = new Map([[ADDRESS.key, current]]);
  const appendStarted = deferred<undefined>();
  let committedRequest: JournalCaptureRequestV1 | undefined;
  let delivered: DeliveryReceipt = NO_RECEIPT;

  const isCaptureReady = (binding: JournalProfileBindingV1): boolean =>
    registeredBindings.has(binding);
  const readCommitted: JournalCapturePorts['readCommitted'] = (binding, key) =>
    Promise.resolve(
      isCaptureReady(binding)
        ? { current: committed.get(key) ?? { state: 'absent' }, wipe }
        : { current: { state: 'unread' }, wipe: null },
    );
  const append = jasmine
    .createSpy<JournalCapturePorts['append']>('append')
    .and.callFake(async (binding, request) => {
      if (!isCaptureReady(binding)) return 'rejected';
      appendStarted.resolve(undefined);
      const result = await appendResult;
      if (result === 'committed') {
        committed.set(request.key, {
          state: 'value',
          ver: request.ver,
          value: request.value,
        });
        committedRequest = request;
      }
      return result;
    });
  const triggerSync =
    jasmine.createSpy<JournalCapturePorts['triggerSync']>('triggerSync');
  const readDeliveryReceipt: JournalCapturePorts['readDeliveryReceipt'] = (
    binding,
    { requestId, key, ver },
  ) =>
    Promise.resolve(
      isCaptureReady(binding) &&
        committedRequest?.requestId === requestId &&
        committedRequest.key === key &&
        committedRequest.ver === ver
        ? delivered
        : NO_RECEIPT,
    );

  const ports: JournalCapturePorts = {
    isCaptureReady,
    readCommitted,
    append,
    triggerSync,
    readDeliveryReceipt,
  };
  const host: JournalCaptureV1 = createJournalCaptureV1(ports);
  return {
    host,
    appendStarted: appendStarted.promise,
    append,
    triggerSync,
    confirmDelivery: (receipt: SavedReceipt): void => {
      if (!committedRequest) throw new Error('Delivery requires a committed append');
      delivered = { sync: 'ok', receipt };
    },
  };
};

describe('journal capture V1', () => {
  it('keeps the first call pending and syncs once after durable append', async () => {
    const appendResult = deferred<AppendResult>();
    const { host, appendStarted, append, triggerSync } = setup({
      appendResult: appendResult.promise,
    });

    const capture = host.captureJournalWrite(BINDING, REQUEST);
    await appendStarted;
    expect(append).toHaveBeenCalledOnceWith(BINDING, REQUEST);
    await expectAsync(capture).toBePending();
    expect(triggerSync).not.toHaveBeenCalled();

    appendResult.resolve('committed');
    expect(await capture).toEqual({ state: 'committed', transferred: 1 });
    expect(triggerSync).toHaveBeenCalledOnceWith(BINDING);
  });

  it('reuses the committed outcome on an exact retry with the original request ID', async () => {
    const { host, append, triggerSync } = setup();

    expect(await host.captureJournalWrite(BINDING, REQUEST)).toEqual({
      state: 'committed',
      transferred: 1,
    });
    expect(await host.captureJournalWrite(BINDING, { ...REQUEST })).toEqual({
      state: 'committed',
      transferred: 0,
    });
    expect(append).toHaveBeenCalledOnceWith(BINDING, REQUEST);
    expect(triggerSync).toHaveBeenCalledOnceWith(BINDING);
  });

  it('retains the confirmed value and issues no receipt after a proven append rejection', async () => {
    const { host, append, triggerSync } = setup({
      current: PREVIOUS,
      appendResult: Promise.resolve('rejected'),
    });
    const request = { ...REQUEST, base: PREVIOUS_VER };
    const rejected = { state: 'rejected', code: 'capture-rejected' } as const;

    expect(await host.captureJournalWrite(BINDING, request)).toEqual(rejected);
    expect(append).toHaveBeenCalledOnceWith(BINDING, request);
    expect(triggerSync).not.toHaveBeenCalled();
    expect(await host.getJournalCaptureState(BINDING, ADDRESS)).toEqual({
      address: ADDRESS,
      capture: rejected,
      current: PREVIOUS,
    });
    expect(await host.getJournalSaveReceipt(BINDING, ADDRESS)).toEqual({
      address: ADDRESS,
      ...NO_RECEIPT,
    });
  });

  for (const { name, current, wipe } of [
    { name: 'stale base', current: PREVIOUS, wipe: 'absent' },
    {
      name: 'stale wipe observation',
      current: { state: 'absent' } as const,
      wipe: WIPE_VER,
    },
  ]) {
    it(`rejects a ${name} without append, sync, or receipt`, async () => {
      const { host, append, triggerSync } = setup({ current, wipe });

      expect(await host.captureJournalWrite(BINDING, REQUEST)).toEqual({
        state: 'rejected',
        code: 'capture-rejected',
      });
      expect(append).not.toHaveBeenCalled();
      expect(triggerSync).not.toHaveBeenCalled();
      const state = await host.getJournalCaptureState(BINDING, ADDRESS);
      expect(state.current).toEqual(current);
      expect(await host.getJournalSaveReceipt(BINDING, ADDRESS)).toEqual({
        address: ADDRESS,
        ...NO_RECEIPT,
      });
    });
  }

  it('reads the committed bytes and requires its own delivery receipt for saved', async () => {
    const { host, confirmDelivery } = setup();
    const outcome = await host.captureJournalWrite(BINDING, REQUEST);

    expect(outcome).toEqual({ state: 'committed', transferred: 1 });
    expect(await host.getJournalCaptureState(BINDING, ADDRESS)).toEqual({
      address: ADDRESS,
      capture: outcome,
      current: { state: 'value', value: REQUEST.value, ver: ADDRESS.ver },
    });
    expect(await host.getJournalSaveReceipt(BINDING, ADDRESS)).toEqual({
      address: ADDRESS,
      ...NO_RECEIPT,
    });

    const hash = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(REQUEST.value),
    );
    const receipt = {
      state: 'saved',
      savedAt: CREATED_AT + 2000,
      valueSha256: Array.from(new Uint8Array(hash), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join(''),
    } as const;
    confirmDelivery(receipt);

    expect(await host.getJournalSaveReceipt(BINDING, ADDRESS)).toEqual({
      address: ADDRESS,
      sync: 'ok',
      receipt,
    });
  });
});
