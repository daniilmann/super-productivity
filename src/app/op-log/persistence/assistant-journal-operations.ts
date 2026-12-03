import { extractEntityFromPayload } from '@sp/sync-core';
import type { Action } from '@ngrx/store';
import {
  ActionType,
  isMultiEntityPayload,
  Operation,
  OpType,
} from '../core/operation.types';
import { STORE_NAMES, OPS_INDEXES } from './db-keys.const';
import type { OpLogTx } from './op-log-db-adapter';
import { decodeStoredEntry } from './operation-log-store-rows';
import type { StoredOperationLogEntry } from './operation-log-store-rows';
import { CURRENT_SCHEMA_VERSION } from './schema-migration.service';
import type {
  AssistantAttemptPlan,
  AssistantAttemptRecovery,
  AssistantOperationRef,
} from './assistant-journal.types';

// Keep the reservation on the local action instance and out of the replay payload.
const decisionOperationIds = new WeakMap<Action, string>();

export const reserveKrDecisionOperationId = (action: Action, opId: string): void => {
  decisionOperationIds.set(action, opId);
};

export const getKrDecisionOperationId = (action: Action): string | undefined =>
  decisionOperationIds.get(action);

const matchesPluginWrite = (
  op: Operation,
  ref: AssistantOperationRef,
  clientId: string,
): boolean => {
  if (
    op.id !== ref.opId ||
    op.entityId !== ref.entityId ||
    op.actionType !== ActionType.PLUGIN_UPSERT_USER_DATA ||
    op.opType !== OpType.Update ||
    op.entityType !== 'PLUGIN_USER_DATA' ||
    op.clientId !== clientId ||
    !isMultiEntityPayload(op.payload) ||
    op.payload.entityChanges.length !== 0 ||
    (op.entityIds !== undefined &&
      (op.entityIds.length !== 1 || op.entityIds[0] !== ref.entityId))
  ) {
    return false;
  }
  const value = extractEntityFromPayload(op.payload, 'pluginUserData');
  return value?.['id'] === ref.entityId && typeof value['data'] === 'string';
};

export const matchesOperation = (
  op: Operation,
  ref: AssistantOperationRef,
  clientId: string,
): boolean =>
  op.schemaVersion === CURRENT_SCHEMA_VERSION && matchesPluginWrite(op, ref, clientId);

export const plannedRowsAreAbsent = async (
  tx: OpLogTx,
  { fact, outcome }: AssistantAttemptPlan,
): Promise<boolean> => {
  const keys = await Promise.all(
    [fact, outcome].map(({ opId }) =>
      tx.getKeyFromIndex(STORE_NAMES.OPS, OPS_INDEXES.BY_ID, opId),
    ),
  );
  return keys.every((key) => key === undefined);
};

export const matchesRecoveryLink = async (
  tx: OpLogTx,
  ref: AssistantOperationRef,
  clientId: string,
  link: AssistantAttemptRecovery['offered'],
): Promise<boolean> => {
  if (ref.entityId !== link.entityId) return false;
  const stored = await tx.getFromIndex<StoredOperationLogEntry>(
    STORE_NAMES.OPS,
    OPS_INDEXES.BY_ID,
    ref.opId,
  );
  if (
    stored?.source !== 'local' ||
    stored.rejectedAt !== undefined ||
    stored.reducerRejectedAt !== undefined
  )
    return false;
  const { op } = decodeStoredEntry(stored);
  return (
    matchesPluginWrite(op, ref, clientId) &&
    extractEntityFromPayload(op.payload, 'pluginUserData')?.['data'] === link.wrapper
  );
};
