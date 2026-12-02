import { deepEqual, extractEntityFromPayload } from '@sp/sync-core';
import type { KrExactLink } from '../../../electron/assistant-exchange/kr-host-protocol';
import {
  ActionType,
  isFullStateOpType,
  isMultiEntityPayload,
  OpType,
} from '../op-log/core/operation.types';
import type { Operation, OperationLogEntry } from '../op-log/core/operation.types';
import { syncOpToOperation } from '../op-log/sync/operation-sync.util';
import { getOpEntityIds } from '../op-log/util/get-op-entity-ids.util';
import type { KrOwnPageCheck } from './assistant-kr-authenticated-reader';
import type { Receipt } from './save-confirmation/receipt-store';

const WIPE_ENTITY = 'sp-telos:meta:wipe';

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

export const exactRemoteLinks = (
  own: readonly KrOwnLink[],
): KrOwnPageCheck & { complete(): boolean } => {
  const linksById = new Map(own.map((item) => [item.link.opId, item]));
  const verified = new Set<string>();
  const touched = new Set<string>();
  const verify: KrOwnPageCheck['verify'] = (page, decodedOwn) => {
    for (const observed of page) {
      const awaited = linksById.get(observed.opId);
      if (observed.kind === 'initial-import') {
        if (awaited) return false;
        continue;
      }
      if (awaited) {
        const decoded = decodedOwn.get(observed.opId);
        if (!decoded || awaited !== own[verified.size]) return false;
        const op = syncOpToOperation(decoded);
        if (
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
      } else if (
        observed.changes.some((change) =>
          touched.has(
            'sp-telos:' + (change.kind === 'put' ? change.value.key : change.key),
          ),
        )
      ) {
        return false;
      }
    }
    return true;
  };

  return {
    opIds: new Set(linksById.keys()),
    verify,
    complete: () => verified.size === own.length,
  };
};
