import { CURRENT_SCHEMA_VERSION } from '@sp/shared-schema';
import { clearSessionKeyCache, setArgon2ParamsForTesting } from '@sp/sync-core';
import { convertOpToAction } from '../op-log/apply/operation-converter.util';
import { OperationCaptureService } from '../op-log/capture/operation-capture.service';
import { ActionType, Operation, OpType } from '../op-log/core/operation.types';
import { OperationEncryptionService } from '../op-log/sync/operation-encryption.service';
import { readAuthenticatedKrHistory } from './assistant-kr-authenticated-reader';
import { readKrStockChanges } from './assistant-kr-stock-read';
import { pluginUserDataReducer } from './store/plugin-user-data.reducer';
import { deletePluginUserData, upsertPluginUserData } from './store/plugin.actions';

describe('protected stock replay correspondence', () => {
  const key = 'assistant-kr-value:01900000-0000-7000-8000-000000000007';
  const id = 'sp-telos:' + key;
  const item = { id, data: 'synthetic bytes' };
  const makeOp = (
    action:
      | ReturnType<typeof upsertPluginUserData>
      | ReturnType<typeof deletePluginUserData>,
    changes: unknown[],
  ): Operation => {
    const { type, meta, ...actionPayload } = action;
    const actionType = Object.values(ActionType).find(
      (candidate: string) => candidate === type,
    );
    if (!actionType) throw new Error('Expected a stock action type');
    return {
      id: '01900000-0000-7000-8000-000000000001',
      clientId: 'syntheticClient',
      actionType,
      opType: meta.opType,
      entityType: meta.entityType,
      entityId: meta.entityId,
      entityIds: [meta.entityId],
      payload: { actionPayload, entityChanges: changes },
      schemaVersion: CURRENT_SCHEMA_VERSION,
      timestamp: 1000,
      vectorClock: { syntheticClient: 1 },
    };
  };
  const descriptor = {
    entityType: 'PLUGIN_USER_DATA',
    entityId: id,
    opType: OpType.Update,
    changes: item,
  };

  it('reports the same put applied by stock replay once at the source position', async () => {
    const op = makeOp(upsertPluginUserData({ pluginUserData: item }), [descriptor]);
    const applied = pluginUserDataReducer([], convertOpToAction(op));
    const changes = await readKrStockChanges(op);
    expect(applied).toEqual([item]);
    expect(changes.length).toBe(1);
    expect(changes[0]).toEqual(
      jasmine.objectContaining({
        kind: 'put',
        value: jasmine.objectContaining({ key, bytes: applied[0].data }),
      }),
    );
  });

  it('ties the replayed value to its authenticated readback position', async () => {
    setArgon2ParamsForTesting({ parallelism: 1, memorySize: 8, iterations: 1 });
    try {
      const action = upsertPluginUserData({ pluginUserData: item });
      const captured = new OperationCaptureService().extractEntityChanges(action);
      expect(captured).toEqual([]);
      const op = makeOp(action, captured);
      const applied = pluginUserDataReducer([], convertOpToAction(op));
      const crypto = new OperationEncryptionService();
      const [wire] = await crypto.encryptOperations([op], 'synthetic secret');
      const history = await readAuthenticatedKrHistory(
        {
          downloadOps: () =>
            Promise.resolve({
              ops: [{ op: wire, serverSeq: 1, receivedAt: 1000 }],
              latestSeq: 1,
              hasMore: false,
            }),
        },
        {
          line: { accountId: '23', httpsOrigin: 'https://stock.invalid', lineId: 'line' },
          applied: 1,
          isCurrent: () => true,
          decrypt: (page) => crypto.decryptOperations(page, 'synthetic secret'),
        },
      );
      expect(history?.operations[0]).toEqual(
        jasmine.objectContaining({
          serverSeq: 1,
          opId: op.id,
          changes: [
            jasmine.objectContaining({
              kind: 'put',
              value: jasmine.objectContaining({ key, bytes: applied[0].data }),
            }),
          ],
        }),
      );
    } finally {
      clearSessionKeyCache();
      setArgon2ParamsForTesting();
    }
  });

  it('preserves ordinary operations and direct protected deletion', async () => {
    const ordinary = { id: 'ordinary', data: 'ordinary bytes' };
    const other = makeOp(upsertPluginUserData({ pluginUserData: ordinary }), []);
    expect(pluginUserDataReducer([], convertOpToAction(other))).toEqual([ordinary]);
    expect(await readKrStockChanges(other)).toEqual([]);
    const deletion = makeOp(deletePluginUserData({ pluginId: id }), []);
    expect(pluginUserDataReducer([item], convertOpToAction(deletion))).toEqual([]);
    expect(await readKrStockChanges(deletion)).toEqual([{ kind: 'delete', key }]);
  });

  it('rejects an unsupported protected descriptor', async () => {
    const op = makeOp(upsertPluginUserData({ pluginUserData: item }), [
      { ...descriptor, changes: { id } },
    ]);
    await expectAsync(readKrStockChanges(op)).toBeRejected();
  });
});
