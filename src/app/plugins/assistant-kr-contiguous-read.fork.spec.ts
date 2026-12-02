import { CURRENT_SCHEMA_VERSION } from '@sp/shared-schema';
import {
  clearSessionKeyCache,
  deepEqual,
  setArgon2ParamsForTesting,
} from '@sp/sync-core';
import { stripLocalOnlySyncSettingsFromAppData } from '../features/config/local-only-sync-settings.util';
import { DOWNLOAD_PAGE_SIZE } from '../op-log/core/operation-log.const';
import { ActionType, OpType } from '../op-log/core/operation.types';
import type {
  OperationSyncCapable,
  SuperSyncOpDownloadResponse,
  SyncOperation,
} from '../op-log/sync-providers/provider.interface';
import { OperationEncryptionService } from '../op-log/sync/operation-encryption.service';
import { createValidAppData } from '../op-log/validation/state-validity-test-utils';
import { readContiguousKrOps } from './assistant-kr-contiguous-read';

describe('readContiguousKrOps with a stock SuperSync initial snapshot', () => {
  const clientId = 'synthetic-client';
  const encryptKey = 'synthetic-contiguous-read-test-key';
  const timestamp = Date.UTC(2026, 0, 1);
  const crypto = new OperationEncryptionService();
  const isCurrent = (): boolean => true;

  let page: SuperSyncOpDownloadResponse;
  let provider: Pick<
    OperationSyncCapable<'superSyncOps'>,
    'downloadOps' | 'providerMode' | 'supportsOperationSync'
  >;
  let downloadOps: jasmine.Spy<OperationSyncCapable<'superSyncOps'>['downloadOps']>;
  let verify: jasmine.Spy<(ops: SyncOperation[]) => Promise<boolean>>;

  beforeAll(() => {
    setArgon2ParamsForTesting({ parallelism: 1, memorySize: 8, iterations: 1 });
  });

  afterAll(() => {
    clearSessionKeyCache();
    setArgon2ParamsForTesting();
  });

  beforeEach(async () => {
    const snapshot = stripLocalOnlySyncSettingsFromAppData(createValidAppData());
    const plaintext: SyncOperation[] = Array.from({ length: 9 }, (_, index) => {
      const seq = index + 1;
      const metadata = {
        id: `01900000-0000-7000-8000-${String(seq).padStart(12, '0')}`,
        clientId,
        vectorClock: { [clientId]: seq },
        timestamp: timestamp + index,
        schemaVersion: CURRENT_SCHEMA_VERSION,
      };
      if (seq === 1) {
        return {
          ...metadata,
          actionType: ActionType.LOAD_ALL_DATA,
          opType: 'SYNC_IMPORT',
          entityType: 'ALL',
          payload: snapshot,
        };
      }
      const entityId = `synthetic-plugin:entry:${String(seq)}`;
      return {
        ...metadata,
        actionType: ActionType.PLUGIN_UPSERT_USER_DATA,
        opType: OpType.Update,
        entityType: 'PLUGIN_USER_DATA',
        entityId,
        payload: {
          actionPayload: {
            pluginUserData: { id: entityId, data: `synthetic-value-${String(seq)}` },
          },
          entityChanges: [],
        },
      };
    });
    const encrypted = await crypto.encryptOperations(plaintext, encryptKey);
    page = {
      ops: encrypted.map((op, index) => ({
        op,
        serverSeq: index + 1,
        receivedAt: op.timestamp + 1,
      })),
      latestSeq: 9,
      hasMore: false,
      snapshotVectorClock: { [clientId]: 1 },
    };
    downloadOps = jasmine.createSpy('SuperSync download');
    provider = { downloadOps, providerMode: 'superSyncOps', supportsOperationSync: true };
    downloadOps.withArgs(0, undefined, DOWNLOAD_PAGE_SIZE).and.resolveTo(page);
    const expectedPayloads: unknown = JSON.parse(
      JSON.stringify(plaintext.map(({ payload }) => payload)),
    );
    verify = jasmine.createSpy('verify').and.callFake(async (ops: SyncOperation[]) => {
      if (ops.some(({ isPayloadEncrypted }) => isPayloadEncrypted !== true)) return false;
      try {
        const decoded = await crypto.decryptOperations(ops, encryptKey);
        return deepEqual(
          decoded.map(({ payload }) => payload),
          expectedPayloads,
        );
      } catch {
        return false;
      }
    });
  });

  it('returns the observed head after verifying the encrypted snapshot and all eight updates', async () => {
    const head = await readContiguousKrOps(provider, isCurrent, verify);

    expect(downloadOps).toHaveBeenCalledOnceWith(0, undefined, DOWNLOAD_PAGE_SIZE);
    expect(verify).toHaveBeenCalledOnceWith(page.ops.map(({ op }) => op));
    expect(head).toBe(9);
  });

  it('rejects a page starting after position 1 before verification', async () => {
    page.ops = page.ops.map((row) => ({ ...row, serverSeq: row.serverSeq + 1 }));
    page.latestSeq++;

    expect(await readContiguousKrOps(provider, isCurrent, verify)).toBeUndefined();
    expect(verify).not.toHaveBeenCalled();
  });

  it('rejects a later full-state operation before verification', async () => {
    const later = page.ops[4];
    later.op = { ...page.ops[0].op, id: later.op.id, vectorClock: later.op.vectorClock };

    expect(await readContiguousKrOps(provider, isCurrent, verify)).toBeUndefined();
    expect(verify).not.toHaveBeenCalled();
  });

  for (const [label, seq] of [
    ['initial snapshot', 1],
    ['tail update', 9],
  ] as const) {
    it(`rejects the whole range when verification cannot authenticate the ${label}`, async () => {
      const { op: target } = page.ops[seq - 1];
      if (typeof target.payload !== 'string')
        throw new Error('Expected encrypted payload');
      const bytes = atob(target.payload);
      const lastByte = bytes.charCodeAt(bytes.length - 1) ^ 1;
      target.payload = btoa(bytes.slice(0, -1) + String.fromCharCode(lastByte));

      expect(await readContiguousKrOps(provider, isCurrent, verify)).toBeUndefined();
      expect(verify).toHaveBeenCalledOnceWith(page.ops.map(({ op }) => op));
    });
  }
});
