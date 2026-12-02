import { CURRENT_SCHEMA_VERSION } from '@sp/shared-schema';
import { clearSessionKeyCache, setArgon2ParamsForTesting } from '@sp/sync-core';
import { stripLocalOnlySyncSettingsFromAppData } from '../features/config/local-only-sync-settings.util';
import { ActionType, OpType } from '../op-log/core/operation.types';
import type {
  OperationSyncCapable,
  SyncOperation,
} from '../op-log/sync-providers/provider.interface';
import { validateOpDownloadResponse } from '../op-log/sync-providers/super-sync/response-validators';
import { OperationEncryptionService } from '../op-log/sync/operation-encryption.service';
import { createValidAppData } from '../op-log/validation/state-validity-test-utils';
import {
  hasSameKrHead,
  readAuthenticatedKrHistory,
} from './assistant-kr-authenticated-reader';
import {
  bindKrLiveCut,
  canonicalKrWire,
  digestKrText,
  verifyKrInitialStock,
} from './assistant-kr-readback-format';
import type {
  KrInitialStock,
  KrPosition,
  KrStockDescriptor,
  KrSnapshotAnchor,
} from './assistant-kr-readback-ports';

describe('authenticated protected KR history', () => {
  const line = {
    accountId: '23',
    httpsOrigin: 'https://stock.invalid',
    lineId: 'synthetic-line',
  };
  const id = (seq: number): string =>
    '01900000-0000-7000-8000-' + String(seq).padStart(12, '0');
  const factKey = 'assistant-kr-value:' + id(7);
  const wipeKey = 'meta:wipe';
  const clientId = 'synthetic-client';
  const crypto = new OperationEncryptionService();
  const key = 'synthetic-test-secret';
  const upsert = (entityId: string, data: string): Partial<SyncOperation> => ({
    actionType: ActionType.PLUGIN_UPSERT_USER_DATA,
    entityId,
    payload: {
      actionPayload: { pluginUserData: { id: entityId, data } },
      entityChanges: [],
    },
  });
  const op = (seq: number, overrides?: Partial<SyncOperation>): SyncOperation => ({
    id: id(seq),
    clientId,
    actionType: ActionType.PLUGIN_UPSERT_USER_DATA,
    opType: OpType.Update,
    entityType: 'PLUGIN_USER_DATA',
    entityId: 'unrelated-plugin',
    payload: { pluginUserData: { id: 'unrelated-plugin', data: 'unrelated value' } },
    schemaVersion: CURRENT_SCHEMA_VERSION,
    timestamp: 1000 + seq,
    vectorClock: { [clientId]: seq },
    ...overrides,
  });
  const genesis = (pluginUserData: { id: string; data: string }[] = []): SyncOperation =>
    op(1, {
      actionType: ActionType.LOAD_ALL_DATA,
      opType: 'SYNC_IMPORT',
      entityType: 'ALL',
      entityId: undefined,
      syncImportReason: 'SERVER_MIGRATION',
      payload: stripLocalOnlySyncSettingsFromAppData({
        ...createValidAppData(),
        pluginUserData,
      }),
    });

  const providerFor = (
    ops: SyncOperation[],
    withSnapshot = false,
  ): Pick<OperationSyncCapable, 'downloadOps'> => ({
    downloadOps: (cursor) => {
      const row = { op: ops[cursor], serverSeq: cursor + 1, receivedAt: 9999 };
      const response = {
        latestSeq: ops.length,
        hasMore: cursor < ops.length - 1,
        ops: cursor < ops.length ? [row] : [],
        ...(withSnapshot && cursor === 0 && { snapshotVectorClock: { [clientId]: 1 } }),
      };
      return Promise.resolve(
        validateOpDownloadResponse(JSON.parse(JSON.stringify(response))),
      );
    },
  });
  const context = (
    applied: number,
    initial?: KrInitialStock,
  ): Parameters<typeof readAuthenticatedKrHistory>[1] => ({
    line,
    applied,
    initial,
    isCurrent: () => true,
    decrypt: (page: SyncOperation[]) => crypto.decryptOperations(page, key),
  });

  // Independent expected bytes: stock op fields, sorted UTF-16 keys, no receivedAt or serverSeq.
  const sourceFor = async (wire: SyncOperation): Promise<KrPosition> => ({
    serverSeq: 1,
    opId: wire.id,
    wireDigest: await digestKrText(canonicalKrWire(wire)),
  });
  const retained = async (
    source: KrPosition,
    rows: KrStockDescriptor[] = [],
  ): Promise<KrSnapshotAnchor> => ({
    format: 1 as const,
    line,
    source,
    stockDigest: await digestKrText(
      JSON.stringify([
        'planner.assistant-kr.stock.v1',
        { accountId: line.accountId, httpsOrigin: line.httpsOrigin, lineId: line.lineId },
        { opId: source.opId, serverSeq: source.serverSeq, wireDigest: source.wireDigest },
        rows,
      ]),
    ),
  });

  beforeAll(() => {
    setArgon2ParamsForTesting({ parallelism: 1, memorySize: 8, iterations: 1 });
  });
  afterAll(() => {
    clearSessionKeyCache();
    setArgon2ParamsForTesting();
  });

  it('hashes the original stock op fields using JCS and preserves ordered entity IDs', async () => {
    const wire = op(1, {
      schemaVersion: 3,
      vectorClock: Object.fromEntries([
        ['2', 2],
        ['10', 10],
        ['a', 1],
      ]),
      entityIds: ['second', 'first'],
      payload: 'ciphertext☃',
      isPayloadEncrypted: true,
      syncImportReason: undefined,
      repairBaseServerSeq: 0,
    });
    const exact =
      '{"actionType":"[Plugin] Upsert User Data","clientId":"synthetic-client","entityId":"unrelated-plugin","entityIds":["second","first"],"entityType":"PLUGIN_USER_DATA","id":"01900000-0000-7000-8000-000000000001","isPayloadEncrypted":true,"opType":"UPD","payload":"ciphertext☃","repairBaseServerSeq":0,"schemaVersion":3,"timestamp":1001,"vectorClock":{"10":10,"2":2,"a":1}}';
    expect(canonicalKrWire(wire)).toBe(exact);
    expect((await sourceFor(wire)).wireDigest).toBe(await digestKrText(exact));
    expect((await sourceFor({ ...wire, payload: 'ciphertext❄' })).wireDigest).not.toBe(
      (await sourceFor(wire)).wireDigest,
    );
  });

  it('reads stock genesis and every position as protected effects without an originating receipt', async () => {
    const fact = 'sp-telos:' + factKey;
    const wipe = 'sp-telos:' + wipeKey;
    const [first, ...tail] = await crypto.encryptOperations(
      [
        genesis([{ id: 'ordinary', data: 'manual' }]),
        op(2),
        op(3, upsert(fact, 'exact fact')),
        op(4, upsert(fact, '{"deleted":true,"v":2,"ver":"' + id(4) + '"}')),
        op(5, {
          actionType: ActionType.PLUGIN_DELETE_USER_DATA,
          opType: OpType.Delete,
          entityId: fact,
          payload: { pluginId: fact },
        }),
        op(6, upsert(wipe, '{"v":2,"ver":"' + id(6) + '"}')),
      ],
      key,
    );
    const source = await sourceFor(first);
    const provider = providerFor([first, ...tail], true);
    const history = await readAuthenticatedKrHistory(
      provider,
      context(6, {
        kind: 'clean-pairing',
        anchor: await retained(source),
      }),
    );
    expect(history?.operations.map(({ serverSeq }) => serverSeq)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect(history?.operations[0]).toEqual({
      ...source,
      kind: 'initial-import',
      encrypted: true,
      values: [],
    });
    expect(history?.operations[1]).toEqual({
      serverSeq: 2,
      opId: id(2),
      wireDigest: await digestKrText(canonicalKrWire(tail[0])),
      kind: 'delta',
      clientId,
      changes: [],
    });
    expect(history?.operations[3]).toEqual(
      jasmine.objectContaining({
        changes: [
          {
            kind: 'put',
            value: {
              key: factKey,
              bytes: '{"deleted":true,"v":2,"ver":"' + id(4) + '"}',
              wrapperDigest: await digestKrText(
                '{"deleted":true,"v":2,"ver":"' + id(4) + '"}',
              ),
            },
          },
        ],
      }),
    );
    expect(history?.operations[4]).toEqual(
      jasmine.objectContaining({ changes: [{ kind: 'delete', key: factKey }] }),
    );
    expect(history?.operations[5]).toEqual(
      jasmine.objectContaining({
        changes: [
          jasmine.objectContaining({ value: jasmine.objectContaining({ key: wipeKey }) }),
        ],
      }),
    );
    expect(await hasSameKrHead(provider, 6)).toBeTrue();
    expect(await hasSameKrHead(provider, 5)).toBeFalse();
  });

  it('requires the independently supplied position and empty stock before any own link check', async () => {
    const [first] = await crypto.encryptOperations([genesis()], key);
    const source = await sourceFor(first);
    const provider = providerFor([first], true);
    const verify = jasmine.createSpy().and.returnValue(true);
    const check = { opIds: new Set<string>(), verify };
    expect(await readAuthenticatedKrHistory(provider, context(1), check)).toBeUndefined();
    const wrongSource = { ...source, wireDigest: 'a'.repeat(64) };
    expect(
      await readAuthenticatedKrHistory(
        provider,
        context(1, {
          kind: 'clean-pairing',
          anchor: await retained(wrongSource),
        }),
        check,
      ),
    ).toBeUndefined();
    expect(verify).not.toHaveBeenCalled();
  });

  it('verifies retained composition byte-for-byte but declines it at the pinned live adapter', async () => {
    const data = '{"deleted":true,"v":2,"ver":"' + id(1) + '"}';
    const [first] = await crypto.encryptOperations(
      [genesis([{ id: 'sp-telos:' + factKey, data }])],
      key,
    );
    const source = await sourceFor(first);
    const digest = await digestKrText(data);
    const row: KrStockDescriptor = {
      key: factKey,
      kind: 'tombstone',
      valueDigest: digest,
      ver: id(1),
      wrapperDigest: digest,
    };
    const initial: KrInitialStock = {
      kind: 'retained-stock',
      anchor: await retained(source, [row]),
      rows: [row],
    };
    const value = { key: factKey, bytes: data, wrapperDigest: digest };
    expect(await verifyKrInitialStock(initial, line, source, [value])).toBeTrue();
    expect(await verifyKrInitialStock(initial, line, source, [])).toBeFalse();
    expect(
      await verifyKrInitialStock(initial, line, source, [{ ...value, bytes: '{}' }]),
    ).toBeFalse();
    const provider = providerFor([first], true);
    expect(
      await readAuthenticatedKrHistory(provider, context(1, initial)),
    ).toBeUndefined();
    expect(
      await readAuthenticatedKrHistory(
        provider,
        context(1, {
          kind: 'clean-pairing',
          anchor: await retained(source),
        }),
      ),
    ).toBeUndefined();
  });

  it('keeps complete compound effects at their original position and refuses partial effects', async () => {
    const fact = 'sp-telos:' + factKey;
    const batch = (
      changes: unknown,
      pluginUserData = { id: fact, data: 'compound bytes' },
    ): SyncOperation =>
      op(1, {
        actionType: ActionType.PLUGIN_UPSERT_USER_DATA,
        opType: OpType.Update,
        entityId: pluginUserData.id,
        entityIds: [fact],
        payload: {
          actionPayload: { pluginUserData },
          entityChanges: changes,
        },
      });
    const change = {
      entityType: 'PLUGIN_USER_DATA',
      entityId: fact,
      opType: OpType.Update,
      changes: { id: fact, data: 'compound bytes' },
    };
    const wire = await crypto.encryptOperations(
      [
        batch([change]),
        batch([{ ...change, changes: { id: fact } }]),
        batch([{ ...change, changes: { id: fact, data: 'first' } }, change]),
        batch([change], { id: 'unrelated-plugin', data: 'ordinary' }),
      ],
      key,
    );
    expect(
      (await readAuthenticatedKrHistory(providerFor([wire[0]]), context(1)))
        ?.operations[0],
    ).toEqual(
      jasmine.objectContaining({
        serverSeq: 1,
        changes: [
          {
            kind: 'put',
            value: {
              key: factKey,
              bytes: 'compound bytes',
              wrapperDigest: await digestKrText('compound bytes'),
            },
          },
        ],
      }),
    );
    for (const invalid of wire.slice(1))
      expect(
        await readAuthenticatedKrHistory(providerFor([invalid]), context(1)),
      ).toBeUndefined();
  });

  it('rejects unknown history, unavailable decryption and late full-state boundaries', async () => {
    const [plain, late, unknown] = [
      op(1),
      { ...genesis(), id: id(2) },
      op(1, upsert('sp-telos:assistant-future:' + id(9), 'future')),
    ];
    const [first, snapshot, unknownKey] = await crypto.encryptOperations(
      [plain, late, unknown],
      key,
    );
    expect(
      await readAuthenticatedKrHistory(providerFor([plain]), context(1)),
    ).toBeUndefined();
    expect(
      await readAuthenticatedKrHistory(providerFor([unknownKey]), context(1)),
    ).toBeUndefined();
    expect(
      await readAuthenticatedKrHistory(providerFor([first, snapshot]), context(2)),
    ).toBeUndefined();
    expect(
      await readAuthenticatedKrHistory(providerFor([first]), {
        ...context(1),
        decrypt: (page) => crypto.decryptOperations(page, 'unavailable key'),
      }),
    ).toBeUndefined();
  });

  it('requires the applied cursor and a live observation across decryption and cut issuance', async () => {
    const wire = await crypto.encryptOperations([op(1), op(2)], key);
    const provider = providerFor(wire);
    expect(await readAuthenticatedKrHistory(provider, context(1))).toBeUndefined();
    let current = true;
    const readback = await readAuthenticatedKrHistory(provider, context(2));
    expect(readback).toBeDefined();
    if (!readback) return;
    expect(
      await readAuthenticatedKrHistory(provider, {
        ...context(2),
        isCurrent: () => current,
        decrypt: async (page) => {
          const decoded = await crypto.decryptOperations(page, key);
          current = false;
          return decoded;
        },
      }),
    ).toBeUndefined();
    current = true;
    const observation = {
      line,
      readback,
      registryRevision: 'independent-revision',
      current: [],
      isCurrent: () => current,
      refreshHead: () => hasSameKrHead(provider, readback.head),
    };
    const result = await bindKrLiveCut(observation, { serverSeq: 1, opId: id(1) });
    expect(result?.cut.serverSeq).toBe(1);
    expect(result?.observedHead.serverSeq).toBe(2);
    expect(
      await bindKrLiveCut(observation, { serverSeq: 1, opId: id(2) }),
    ).toBeUndefined();
    current = false;
    expect(
      await bindKrLiveCut(observation, { serverSeq: 1, opId: id(1) }),
    ).toBeUndefined();
  });
});
