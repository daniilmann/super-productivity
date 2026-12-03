import { WeeklyRestoreReplayError } from '../../features/tasks/weekly-planning/weekly-restore-action';
import type { Operation } from '../core/operation.types';
import { encodeOperation } from './compact/operation-codec.service';
import {
  decodeStoredEntry,
  type StoredOperationLogEntry,
} from './operation-log-store-rows';

export const RESTORE_EVIDENCE_PREFIX = 'weekly_restore:';

export interface RestoreIdentity {
  key: string;
  bytes: string;
  fingerprint: string;
}

// The compact codec fixes the persisted operation envelope. Sort JSON object keys
// so the same accepted bytes have the same digest after a cold decode.
const canonicalOperation = (op: Operation): string =>
  JSON.stringify(encodeOperation(op), (_key, value: unknown): unknown =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, (value as Record<string, unknown>)[key]]),
        )
      : value,
  );

export const identifyRestore = async (op: Operation): Promise<RestoreIdentity> => {
  const bytes = canonicalOperation(op);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bytes));
  return {
    key: `${RESTORE_EVIDENCE_PREFIX}${op.id}`,
    bytes,
    fingerprint: Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join(''),
  };
};

export const assertRestoreRow = (
  row: StoredOperationLogEntry,
  { bytes }: RestoreIdentity,
): void => {
  if (canonicalOperation(decodeStoredEntry(row).op) !== bytes) {
    throw new WeeklyRestoreReplayError('weeklyRestoreEvidenceMismatch');
  }
};
