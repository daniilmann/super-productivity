import { isRetryableUploadError } from '@sp/sync-providers/http';
import { OpLog } from '../../core/log';
import { stripLocalOnlySyncSettingsFromAppData } from '../../features/config/local-only-sync-settings.util';
import { ClientUpdateRequiredSPError } from '../core/errors/sync-errors';
import {
  assertValidFullStatePayload,
  extractFullStateFromPayload,
  type OpType,
  type OperationLogEntry,
} from '../core/operation.types';
import type { WeeklyUploadAcknowledgements } from '../persistence/weekly-exact-upload';
import type {
  OperationSyncCapable,
  RestorePointType,
} from '../sync-providers/provider.interface';
import type { OperationEncryptionService } from './operation-encryption.service';
import { getSyncErrorCode, handleStorageQuotaError } from './sync-error-utils';
import { captureSnapshot } from './weekly-snapshot-ack';

const getLegacyErrorCode = (message: string): string | undefined => {
  if (message.includes('SYNC_IMPORT_EXISTS')) {
    return 'SYNC_IMPORT_EXISTS';
  }
  return undefined;
};

// These are the host's existing full-state wire values; sync-core's enum
// members are deprecated while the host migration to literals is underway.
const SYNC_IMPORT = 'SYNC_IMPORT';
const BACKUP_IMPORT = 'BACKUP_IMPORT';
const REPAIR = 'REPAIR';

/**
 * Maps an OpType to the snapshot reason expected by the server.
 */
export const opTypeToSnapshotReason = (
  opType: OpType,
): 'initial' | 'recovery' | 'migration' => {
  const wireType: string = opType;
  switch (wireType) {
    case SYNC_IMPORT:
      return 'initial';
    case BACKUP_IMPORT:
      return 'recovery';
    case REPAIR:
      return 'recovery';
    default:
      return 'recovery';
  }
};

export const createSnapshotUpload = (encryption: OperationEncryptionService) => {
  /**
   * Uploads a full-state operation (backup import, repair, sync import) via
   * the snapshot endpoint instead of the ops endpoint. This is more efficient
   * for large payloads as the snapshot endpoint is designed for full state uploads.
   *
   * @param syncProvider - The sync provider to upload to
   * @param entry - The operation log entry containing the full state
   * @param encryptKey - Optional encryption key for E2E encryption
   * @param isCleanSlate - If true, server deletes all data before accepting the snapshot
   */
  return async (
    syncProvider: OperationSyncCapable,
    entry: OperationLogEntry,
    encryptKey: string | undefined,
    isCleanSlate?: boolean,
    regularOps: readonly OperationLogEntry[] = [],
  ): Promise<{
    accepted: boolean;
    serverSeq?: number;
    error?: string;
    errorCode?: string;
    exact?: WeeklyUploadAcknowledgements;
  }> => {
    const op = entry.op;
    const opType: string = op.opType;
    OpLog.normal(
      `OperationLogUploadService: Uploading ${op.opType} operation via snapshot endpoint`,
    );

    const repairBaseServerSeq =
      opType === REPAIR &&
      typeof op.payload === 'object' &&
      op.payload !== null &&
      'repairBaseServerSeq' in op.payload &&
      typeof op.payload.repairBaseServerSeq === 'number'
        ? op.payload.repairBaseServerSeq
        : undefined;

    if (
      opType === REPAIR &&
      syncProvider.providerMode === 'superSyncOps' &&
      syncProvider.supportsCausalRepairSnapshots?.() !== true
    ) {
      return {
        accepted: false,
        error: 'Server does not advertise causal REPAIR snapshot support',
        errorCode: 'REPAIR_CAUSALITY_UNSUPPORTED',
      };
    }

    // Extract state from payload, handling both wrapped and unwrapped formats.
    // Uses shared utility to ensure consistent handling across the codebase.
    let state: unknown = stripLocalOnlySyncSettingsFromAppData(
      extractFullStateFromPayload(op.payload),
    );

    // Validate the payload structure before uploading to catch bugs early.
    // This throws if the payload is malformed (e.g., missing expected keys).
    assertValidFullStatePayload(
      state,
      'OperationLogUploadService._uploadFullStateOpAsSnapshot',
    );

    const confirm = captureSnapshot(syncProvider, entry, state, regularOps);
    const isPayloadEncrypted = !!encryptKey;

    // If encryption is enabled, encrypt the state
    if (encryptKey) {
      OpLog.normal('OperationLogUploadService: Encrypting snapshot payload...');
      state = await encryption.encryptPayload(state, encryptKey);
    }

    // Map operation type to snapshot reason
    const reason = opTypeToSnapshotReason(op.opType);

    try {
      const response = await syncProvider.uploadSnapshot(
        state,
        op.clientId,
        reason,
        op.vectorClock,
        op.schemaVersion,
        isPayloadEncrypted,
        op.id, // CRITICAL: Pass op.id to prevent ID mismatch bugs
        isCleanSlate,
        op.opType as RestorePointType,
        op.syncImportReason,
        repairBaseServerSeq,
      );
      const exact = await confirm?.(state, response, encryptKey, encryption);
      return { ...response, exact };
    } catch (err) {
      // The server refused this app version, not this op: turning the error into
      // a result would classify the full-state op as rejected. Re-throw, as for
      // a missing encryption key, so it stays pending until the app is updated.
      if (err instanceof ClientUpdateRequiredSPError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : 'Unknown error';
      OpLog.error(`OperationLogUploadService: Snapshot upload failed: ${message}`);
      handleStorageQuotaError(err);
      // #11344/#11352: a file-based remote is plain storage. It cannot judge a
      // snapshot: the adapter returns its only verdict (REPAIR_STALE) as a
      // result. A thrown error (auth, permission, a network message the
      // retryable patterns miss, a target switch) says nothing about the op.
      // Classifying it as rejected made the snapshot a permanent upload barrier,
      // so re-throw: the op stays pending and the error reaches the user.
      if (
        syncProvider.providerMode === 'fileSnapshotOps' &&
        !isRetryableUploadError(err instanceof Error ? err : message)
      ) {
        throw err;
      }

      const errorCode = getSyncErrorCode(err) ?? getLegacyErrorCode(message);

      return { accepted: false, error: message, errorCode };
    }
  };
};
