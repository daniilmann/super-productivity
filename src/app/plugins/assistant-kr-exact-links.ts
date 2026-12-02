import { deepEqual, extractEntityFromPayload } from '@sp/sync-core';
import type { KrExactLink } from '../../../electron/assistant-exchange/kr-host-protocol';
import {
  ActionType,
  assertValidFullStatePayload,
  extractFullStateFromPayload,
  isFullStateOpType,
  isMultiEntityPayload,
  OpType,
} from '../op-log/core/operation.types';
import type { Operation, OperationLogEntry } from '../op-log/core/operation.types';
import type { SyncOperation } from '../op-log/sync-providers/provider.interface';
import { syncOpToOperation } from '../op-log/sync/operation-sync.util';
import { getOpEntityIds } from '../op-log/util/get-op-entity-ids.util';
import type { PluginUserDataState } from './plugin-persistence.model';
import type { Receipt } from './save-confirmation/receipt-store';

const WIPE_ENTITY = 'sp-telos:meta:wipe';
const PROTECTED_ENTITY_PREFIX = 'sp-telos:assistant-';

export interface KrLinkValue {
  readonly entityId: string;
  readonly wrapper: string;
  readonly opId?: string;
  readonly seq?: number;
}

export interface KrOwnLink {
  readonly link: KrExactLink;
  readonly receipt: Receipt;
  readonly op: Operation;
}

export const hasExactWrapper = (
  op: Operation,
  { entityId, wrapper }: KrLinkValue,
): boolean => {
  const value = extractEntityFromPayload(op.payload, 'pluginUserData');
  return (
    op.entityId === entityId &&
    getOpEntityIds(op).length === 1 &&
    op.actionType === ActionType.PLUGIN_UPSERT_USER_DATA &&
    op.opType === OpType.Update &&
    op.entityType === 'PLUGIN_USER_DATA' &&
    value?.['id'] === entityId &&
    value['data'] === wrapper &&
    (!isMultiEntityPayload(op.payload) || op.payload.entityChanges.length === 0)
  );
};

export const matchesOwnEntry = (
  entry: OperationLogEntry | undefined,
  { receipt, link }: KrOwnLink,
): entry is OperationLogEntry =>
  entry?.source === 'local' &&
  entry.op.id === link.opId &&
  entry.op.clientId === receipt.clientId &&
  entry.seq === link.seq &&
  entry.rejectedAt === undefined &&
  entry.reducerRejectedAt === undefined &&
  entry.syncedAt !== undefined &&
  hasExactWrapper(entry.op, link);

const touchedKeys = (op: Operation): string[] => [
  ...(op.entityType === 'PLUGIN_USER_DATA' ? getOpEntityIds(op) : []),
  ...(isMultiEntityPayload(op.payload)
    ? op.payload.entityChanges
        .filter(({ entityType }) => entityType === 'PLUGIN_USER_DATA')
        .map(({ entityId }) => entityId)
    : []),
];

export const invalidatesLocalLinks = (
  entry: OperationLogEntry,
  links: readonly KrOwnLink[],
): boolean =>
  isFullStateOpType(entry.op.opType) ||
  touchedKeys(entry.op).some(
    (key) =>
      key === WIPE_ENTITY ||
      links.some(({ link }) => key === link.entityId && entry.seq > link.seq),
  );

const initialPluginData = (payload: unknown): PluginUserDataState | undefined => {
  assertValidFullStatePayload(payload, 'KR initial import');
  const state = extractFullStateFromPayload(payload);
  if (
    'appDataComplete' in payload &&
    (state === payload || Object.keys(payload).length !== 1)
  ) {
    return undefined;
  }
  const items = state['pluginUserData'];
  if (!Array.isArray(items)) return undefined;
  const seen = new Set<string>();
  const data: PluginUserDataState = [];
  for (const item of items as unknown[]) {
    if (
      typeof item !== 'object' ||
      item === null ||
      Array.isArray(item) ||
      Object.keys(item).length !== 2 ||
      !('id' in item) ||
      typeof item.id !== 'string' ||
      !item.id ||
      !('data' in item) ||
      typeof item.data !== 'string' ||
      seen.has(item.id) ||
      item.id === WIPE_ENTITY ||
      item.id.startsWith(PROTECTED_ENTITY_PREFIX)
    ) {
      return undefined;
    }
    seen.add(item.id);
    data.push({ id: item.id, data: item.data });
  }
  return data;
};

const matchesObservedImport = (
  local: OperationLogEntry,
  remote: Operation,
  data: PluginUserDataState,
  firstOwnSeq: number,
): boolean =>
  local.seq < firstOwnSeq &&
  local.rejectedAt === undefined &&
  local.reducerRejectedAt === undefined &&
  (local.source === 'local'
    ? local.syncedAt !== undefined
    : local.applicationStatus === 'applied' || local.applicationStatus === undefined) &&
  local.op.opType === remote.opType &&
  local.op.clientId === remote.clientId &&
  local.op.schemaVersion === remote.schemaVersion &&
  deepEqual(initialPluginData(local.op.payload), data);

export const exactRemoteLinks = (
  own: readonly KrOwnLink[],
  decrypt: (page: SyncOperation[]) => Promise<SyncOperation[]>,
  readLocalOp: (id: string) => Promise<OperationLogEntry | undefined>,
): { verify: (page: SyncOperation[]) => Promise<boolean>; complete: () => boolean } => {
  const linksById = new Map(own.map((item) => [item.link.opId, item]));
  const verified = new Set<string>();
  const touched = new Set<string>();

  const verify = async (page: SyncOperation[]): Promise<boolean> => {
    const decoded = await decrypt(page);
    for (const [index, raw] of decoded.entries()) {
      const op = syncOpToOperation(raw);
      if (isFullStateOpType(op.opType)) {
        const data = initialPluginData(op.payload);
        if (!data || linksById.has(op.id)) return false;
        // The source journal may no longer retain the import, even at an applied head.
        const local = await readLocalOp(op.id);
        if (local && !matchesObservedImport(local, op, data, own[0].link.seq))
          return false;
        continue;
      }
      const awaited = linksById.get(op.id);
      if (awaited) {
        if (
          awaited !== own[verified.size] ||
          page[index]?.isPayloadEncrypted !== true ||
          !hasExactWrapper(op, awaited.link) ||
          op.clientId !== awaited.receipt.clientId ||
          op.schemaVersion !== awaited.op.schemaVersion ||
          op.timestamp !== awaited.op.timestamp ||
          !deepEqual(op.payload, awaited.op.payload)
        ) {
          return false;
        }
        verified.add(op.id);
        touched.add(awaited.link.entityId);
        touched.add(WIPE_ENTITY);
      } else if (touchedKeys(op).some((key) => touched.has(key))) {
        return false;
      }
    }
    return true;
  };

  return { verify, complete: () => verified.size === own.length };
};
