import type { JournalCaptureRequestV1 } from '../../../../packages/plugin-api/src/journal-profile';
import { ActionType, Operation, OpType } from '../../op-log/core/operation.types';
import { STORE_NAMES } from '../../op-log/persistence/db-keys.const';
import { CURRENT_SCHEMA_VERSION } from '../../op-log/persistence/schema-migration.service';
import { uuidv7 } from '../../util/uuid-v7';
import type { JournalDeliveryEvidence } from '../journal-profile-capture';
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
