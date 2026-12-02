import { CURRENT_SCHEMA_VERSION, MIN_SUPPORTED_SCHEMA_VERSION } from '@sp/shared-schema';
import { ACTION_TYPE_ALIASES } from '../op-log/apply/operation-converter.util';
import { getLwwEntityType } from '../op-log/core/lww-update-action-types';
import {
  ActionType,
  ENTITY_TYPES,
  extractFullStateFromPayload,
  isFullStateOpType,
  OpType,
} from '../op-log/core/operation.types';
import type { SyncOperation } from '../op-log/sync-providers/provider.interface';
import { getOpEntityIds } from '../op-log/util/get-op-entity-ids.util';
import { decodeExact, isUuid, WIPE } from './assistant-kr-journal-projection';
import { digestKrText, isKrObject } from './assistant-kr-readback-format';
import type { KrStockChange, KrStockValue } from './assistant-kr-readback-ports';

const namespace = 'sp-telos:';
const prefixes = [
  'assistant-offered:',
  'assistant-decision:',
  'assistant-kr-value:',
  'assistant-outcome:',
];
const pluginData = 'PLUGIN_USER_DATA';
const actionsForPluginData: Readonly<{ upsert: string; remove: string }> = {
  upsert: ActionType.PLUGIN_UPSERT_USER_DATA,
  remove: ActionType.PLUGIN_DELETE_USER_DATA,
};
const deltaTypes: Readonly<{
  create: string;
  update: string;
  delete: string;
  batch: string;
}> = {
  create: OpType.Create,
  update: OpType.Update,
  delete: OpType.Delete,
  batch: OpType.Batch,
};
const actions = new Set<string>(Object.values(ActionType));
const entityTypes = new Set<string>(ENTITY_TYPES);
const opTypes = new Set<string>(Object.values(OpType));

export const isKrStockId = (id: string): boolean =>
  id === namespace + WIPE || id.startsWith(namespace + 'assistant-');

const stockKey = (id: string): string => {
  const key = id.slice(namespace.length);
  if (
    key !== WIPE &&
    !prefixes.some((prefix) => key.startsWith(prefix) && isUuid(key.slice(prefix.length)))
  )
    throw new Error('Unknown protected key');
  return key;
};

const stockValue = async (id: string, wrapper: string): Promise<KrStockValue> => {
  const key = stockKey(id);
  const bytes = await decodeExact(wrapper);
  return { key, bytes, wrapperDigest: await digestKrText(wrapper) };
};

const exactItem = (item: unknown): item is { id: string; data: string } =>
  isKrObject(item) &&
  Object.keys(item).length === 2 &&
  typeof item['id'] === 'string' &&
  item['id'].length > 0 &&
  typeof item['data'] === 'string';

export const readKrStockValues = async (items: unknown): Promise<KrStockValue[]> => {
  if (!Array.isArray(items)) throw new Error('Missing plugin data');
  const seen = new Set<string>();
  const values: KrStockValue[] = [];
  for (const item of items as unknown[]) {
    if (!exactItem(item) || seen.has(item.id)) throw new Error('Invalid plugin data');
    seen.add(item.id);
    if (isKrStockId(item.id)) values.push(await stockValue(item.id, item.data));
  }
  return values;
};

export const initialPluginData = (payload: unknown): unknown => {
  if (!isKrObject(payload)) throw new Error('Invalid snapshot');
  const state = extractFullStateFromPayload(payload);
  if (
    Object.hasOwn(payload, 'appDataComplete') &&
    (state === payload || Object.keys(payload).length !== 1)
  )
    throw new Error('Ambiguous snapshot');
  return state['pluginUserData'];
};

type Mutation =
  | { kind: 'put'; id: string; wrapper: string }
  | { kind: 'delete'; id: string };

const directMutation = (
  op: SyncOperation,
  action: string,
  payload: Record<string, unknown>,
): Mutation | undefined => {
  const lww = getLwwEntityType(action) === pluginData;
  const upsert = action === actionsForPluginData.upsert;
  const remove = action === actionsForPluginData.remove;
  const item = upsert ? payload['pluginUserData'] : payload;
  const id = remove ? payload['pluginId'] : isKrObject(item) ? item['id'] : undefined;
  const protectedId = typeof id === 'string' && isKrStockId(id) ? id : undefined;
  if (!lww && !upsert && !remove) {
    if (
      protectedId ||
      (op.opType !== deltaTypes.batch && getOpEntityIds(op).some(isKrStockId))
    )
      throw new Error('Unknown protected action');
    return undefined;
  }
  if (!protectedId) {
    // Additional declared ids are checked against the exact compound effects below.
    if (op.entityId && isKrStockId(op.entityId))
      throw new Error('Missing primary identity');
    return undefined;
  }
  if (op.entityId !== protectedId || op.entityType !== pluginData)
    throw new Error('Inconsistent protected identity');
  if (remove && op.opType === deltaTypes.delete)
    return { kind: 'delete', id: protectedId };
  if ((upsert || lww) && op.opType === deltaTypes.update && exactItem(item)) {
    if (
      lww &&
      isKrObject(op.payload) &&
      (op.payload['lwwUpdateMode'] === 'patch' ||
        Object.hasOwn(op.payload, 'clearedFields'))
    )
      throw new Error('Unsupported protected patch');
    return { kind: 'put', id: protectedId, wrapper: item.data };
  }
  throw new Error('Unsupported protected operation');
};

const compoundMutation = (change: unknown): Mutation | undefined => {
  if (
    !isKrObject(change) ||
    typeof change['entityType'] !== 'string' ||
    typeof change['entityId'] !== 'string' ||
    typeof change['opType'] !== 'string'
  )
    throw new Error('Invalid entity change');
  const { entityType, entityId, opType, changes } = change;
  if (!entityTypes.has(entityType) || !opTypes.has(opType) || isFullStateOpType(opType))
    throw new Error('Unknown compound effect');
  if (!isKrStockId(entityId)) {
    if (
      entityType === pluginData &&
      isKrObject(changes) &&
      typeof changes['id'] === 'string' &&
      isKrStockId(changes['id'])
    )
      throw new Error('Inconsistent compound identity');
    return undefined;
  }
  if (entityType !== pluginData) throw new Error('Inconsistent compound type');
  if (
    opType === deltaTypes.delete &&
    isKrObject(changes) &&
    Object.keys(changes).every((key) => key === 'id') &&
    (changes['id'] === undefined || changes['id'] === entityId)
  )
    return { kind: 'delete', id: entityId };
  if (
    (opType === deltaTypes.create || opType === deltaTypes.update) &&
    exactItem(changes) &&
    changes.id === entityId
  )
    return { kind: 'put', id: entityId, wrapper: changes.data };
  throw new Error('Unsupported protected entity change');
};

const sameMutation = (a: Mutation, b: Mutation): boolean =>
  a.kind === 'delete' ? b.kind === 'delete' : b.kind === 'put' && a.wrapper === b.wrapper;

const krDeltaPayload = (
  op: SyncOperation,
  action: string,
): {
  readonly actionPayload: Record<string, unknown>;
  readonly changes: readonly unknown[];
} => {
  if (
    (!actions.has(action) && !getLwwEntityType(action)) ||
    !entityTypes.has(op.entityType) ||
    !opTypes.has(op.opType) ||
    isFullStateOpType(op.opType) ||
    op.schemaVersion < MIN_SUPPORTED_SCHEMA_VERSION ||
    op.schemaVersion > CURRENT_SCHEMA_VERSION ||
    !isKrObject(op.payload) ||
    op.syncImportReason !== undefined ||
    op.repairBaseServerSeq !== undefined
  )
    throw new Error('Unknown history operation');
  const envelope = op.payload;
  const compound =
    Object.hasOwn(envelope, 'entityChanges') || Object.hasOwn(envelope, 'actionPayload');
  const actionPayload = compound ? envelope['actionPayload'] : envelope;
  const changes = compound ? envelope['entityChanges'] : [];
  if (!isKrObject(actionPayload) || !Array.isArray(changes))
    throw new Error('Invalid operation payload');

  // Inspect the payload even if the outer envelope declares an unrelated key.
  const nested = actionPayload['pluginUserData'];
  if (Array.isArray(nested) || Object.hasOwn(actionPayload, 'appDataComplete'))
    throw new Error('Unannounced snapshot');
  const nestedId = isKrObject(nested) ? nested['id'] : undefined;
  if (
    typeof nestedId === 'string' &&
    isKrStockId(nestedId) &&
    action !== actionsForPluginData.upsert
  )
    throw new Error('Unknown protected action payload');
  return { actionPayload, changes: changes as unknown[] };
};

export const readKrStockChanges = async (op: SyncOperation): Promise<KrStockChange[]> => {
  const action = ACTION_TYPE_ALIASES[op.actionType] ?? op.actionType;
  const { actionPayload, changes } = krDeltaPayload(op, action);
  const primary = directMutation(op, action, actionPayload);
  const mutations = new Map<string, Mutation>();
  for (const change of changes) {
    const mutation = compoundMutation(change);
    if (!mutation) continue;
    if (
      !primary ||
      primary.id !== mutation.id ||
      !sameMutation(primary, mutation) ||
      mutations.has(mutation.id)
    )
      throw new Error('Ambiguous protected effects');
    mutations.set(mutation.id, mutation);
  }
  if (primary && !mutations.has(primary.id)) mutations.set(primary.id, primary);
  if (getOpEntityIds(op).some((id) => isKrStockId(id) && !mutations.has(id)))
    throw new Error('Missing protected effect');
  const wipe = mutations.get(namespace + WIPE);
  if (wipe && (wipe.kind !== 'put' || mutations.size !== 1))
    throw new Error('Unsupported wipe boundary');

  return Promise.all(
    [...mutations.values()].map(
      async (mutation): Promise<KrStockChange> =>
        mutation.kind === 'delete'
          ? { kind: 'delete', key: stockKey(mutation.id) }
          : { kind: 'put', value: await stockValue(mutation.id, mutation.wrapper) },
    ),
  );
};
