import type { Store } from '@ngrx/store';
import type {
  JournalCaptureRequestV1,
  JournalProfileBindingV1,
} from '../../../../packages/plugin-api/src/journal-profile';
import { ActionType, Operation, OpType } from '../../op-log/core/operation.types';
import type { OperationLogStoreService } from '../../op-log/persistence/operation-log-store.service';
import { STORE_NAMES } from '../../op-log/persistence/db-keys.const';
import { CURRENT_SCHEMA_VERSION } from '../../op-log/persistence/schema-migration.service';
import { uuidv7 } from '../../util/uuid-v7';
import type {
  JournalCaptureV1,
  JournalDeliveryEvidence,
} from '../journal-profile-capture';
import { JOURNAL_PLUGIN_ID } from '../journal-profile-value';
import { selectPluginUserDataFeatureState } from '../store/plugin-user-data.reducer';
import { encodeForPersist } from '../util/plugin-data-codec';
import { composeId } from '../util/plugin-persistence-key.util';
import { sha256 } from '../save-confirmation/receipt-store';

const OTHER = 'B_journalPeer';

export const savedReceipt = async (
  value: string,
): Promise<jasmine.Expected<JournalDeliveryEvidence['receipt']>> => ({
  state: 'saved' as const,
  savedAt: jasmine.any(Number),
  valueSha256: await sha256(new TextEncoder().encode(value)),
});

export const journalRequest = (text = 'Новая запись'): JournalCaptureRequestV1 => {
  const ver = uuidv7();
  return {
    key: 'journal-entry:' + uuidv7(),
    requestId: uuidv7(),
    base: 'absent',
    ver,
    value: JSON.stringify({
      at: 1796112000000,
      createdAt: 1796112000000,
      kind: 'journal-entry',
      text,
      v: 2,
      ver,
    }),
    expectedWipe: 'absent',
    forceSync: true,
  };
};

export const gate = (): { promise: Promise<void>; release: () => void } => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
};

export const pluginUpsert = (id: string, data: string): Operation => ({
  id: uuidv7(),
  actionType: ActionType.PLUGIN_UPSERT_USER_DATA,
  opType: OpType.Update,
  entityType: 'PLUGIN_USER_DATA',
  entityId: id,
  entityIds: [id],
  payload: { actionPayload: { pluginUserData: { id, data } }, entityChanges: [] },
  clientId: OTHER,
  vectorClock: { [OTHER]: 1 },
  timestamp: Date.now(),
  schemaVersion: CURRENT_SCHEMA_VERSION,
});

export const abortNextAppend = (): jasmine.Spy => {
  const add = Reflect.get(IDBObjectStore.prototype, 'add');
  const abort = jasmine.createSpy('abort append transaction');
  spyOn(IDBObjectStore.prototype, 'add').and.callFake(function (
    this: IDBObjectStore,
    value: unknown,
    key?: IDBValidKey,
  ): IDBRequest<IDBValidKey> {
    const request = add.call(this, value, key);
    if (this.name === STORE_NAMES.OPS && !abort.calls.any()) {
      this.transaction.abort();
      abort();
    }
    return request;
  });
  return abort;
};

const exhaustQuotaOnNextAppend = (): {
  fail: jasmine.Spy;
  outcome: Promise<'abort' | 'complete'>;
} => {
  const add = Reflect.get(IDBObjectStore.prototype, 'add');
  const fail = jasmine.createSpy('reject one native OPS add for quota');
  let settle!: (outcome: 'abort' | 'complete') => void;
  const outcome = new Promise<'abort' | 'complete'>((resolve) => (settle = resolve));
  spyOn(IDBObjectStore.prototype, 'add').and.callFake(function (
    this: IDBObjectStore,
    value: unknown,
    key?: IDBValidKey,
  ): IDBRequest<IDBValidKey> {
    if (this.name === STORE_NAMES.OPS && !fail.calls.any()) {
      this.transaction.addEventListener(
        'abort',
        () => {
          settle('abort');
        },
        { once: true },
      );
      this.transaction.addEventListener(
        'complete',
        () => {
          settle('complete');
        },
        { once: true },
      );
      fail();
      throw new DOMException('Synthetic storage quota exhausted', 'QuotaExceededError');
    }
    return add.call(this, value, key);
  });
  return { fail, outcome };
};

interface QuotaFixture {
  host: JournalCaptureV1;
  log: OperationLogStoreService;
  store: Store;
  append: jasmine.Spy<OperationLogStoreService['appendWithVectorClockOverwrite']>;
  triggerSync: jasmine.Spy;
  applyRemote: (op: Operation) => Promise<void>;
}

export const testQuotaRollback = (
  fixture: () => QuotaFixture,
  binding: JournalProfileBindingV1,
): void => {
  it('rolls back a quota-rejected append and accepts a fresh plan for the same key', async () => {
    const { host, log, store, append, triggerSync, applyRemote } = fixture();
    const previous = journalRequest('Кириллица '.repeat(130));
    const previousBytes = await encodeForPersist(previous.value);
    const request = { ...journalRequest(), key: previous.key, base: previous.ver };
    const id = composeId(JOURNAL_PLUGIN_ID, request.key);
    const previousOp = pluginUpsert(id, previousBytes);
    await applyRemote(previousOp);
    append.calls.reset();

    const quota = exhaustQuotaOnNextAppend();
    await host.captureJournalWrite(binding, request);
    expect(quota.fail).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ entityId: id }),
      'local',
    );
    if (!quota.fail.calls.any() || !append.calls.any()) {
      throw new Error('The local append did not reach the native store');
    }
    expect(await quota.outcome).toBe('abort');
    const [failedOp] = append.calls.mostRecent().args;
    expect(await log.getOpById(failedOp.id)).toBeUndefined();
    expect(await log.getOpById(previousOp.id)).toBeDefined();
    expect(await log.getUnsynced()).toEqual([]);
    expect(triggerSync).not.toHaveBeenCalled();

    const observed = await host.getJournalCaptureState(binding, request);
    expect(observed.capture).toEqual({ state: 'rejected', code: 'capture-rejected' });
    expect(observed.current).toEqual({
      state: 'value',
      ver: previous.ver,
      value: previous.value,
    });
    const entries = store.selectSignal(selectPluginUserDataFeatureState);
    expect(entries()).toEqual([{ id, data: previousBytes }]);
    expect(append).toHaveBeenCalledTimes(1);

    const retry = {
      ...journalRequest('Повтор после освобождения места'),
      key: request.key,
      base: previous.ver,
    };
    expect(await host.captureJournalWrite(binding, retry)).toEqual({
      state: 'committed',
      transferred: 1,
    });
    const pending = await log.getUnsynced();
    expect(pending.map(({ op }) => op.entityId)).toEqual([id]);
    expect(pending[0]?.op.id).not.toBe(failedOp.id);
    expect((await host.getJournalCaptureState(binding, retry)).current).toEqual({
      state: 'value',
      ver: retry.ver,
      value: retry.value,
    });
    expect(triggerSync).toHaveBeenCalledTimes(1);
  });
};
