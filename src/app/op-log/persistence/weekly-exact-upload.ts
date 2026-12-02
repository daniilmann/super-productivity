import {
  assertWeeklyActiveOperation,
  type WeeklyActiveOutcome,
} from '../../features/tasks/weekly-planning/weekly-active-outcome';
import {
  canonicalWeeklyJson,
  hashWeeklyJson,
  readWeeklyCommandReceipt,
  type WeeklyCommandReceipt,
} from '../../features/tasks/weekly-planning/weekly-command-receipt';
import { isReturnReasonUpdate } from '../../features/tasks/weekly-planning/weekly-return-reason-outcome';
import { assertWeeklyRestoreOperation } from '../../features/tasks/weekly-planning/weekly-restore-outcome';
import {
  ActionType,
  extractActionPayload,
  type Operation,
  type OperationLogEntry,
} from '../core/operation.types';
import type {
  OpUploadResponse,
  SyncOperation,
} from '../sync-providers/provider.interface';
import {
  decodeStoredEntry,
  type StoredOperationLogEntry,
} from './operation-log-store-rows';

const sameOperationEnvelope = (sent: SyncOperation, stored: Operation): boolean =>
  canonicalWeeklyJson({ ...sent, payload: null }) ===
  canonicalWeeklyJson({ ...stored, payload: null });

export interface WeeklyExactUpload {
  opId: string;
  clientId: string;
  seq: number;
  outcomeSha256: string;
  confirmedAt: number;
}

interface SentOutcome extends Pick<WeeklyExactUpload, 'opId' | 'clientId' | 'seq'> {
  outcomeJson: string;
}

export interface Acknowledgement {
  sent: SentOutcome;
  proof: WeeklyExactUpload;
}

export type WeeklyUploadAcknowledgements = ReadonlyMap<number, Acknowledgement>;

const canonicalOutcome = (outcome: unknown, receipt?: WeeklyCommandReceipt): string =>
  canonicalWeeklyJson(receipt ? { outcome, receipt } : outcome);

export const fingerprintWeeklyActiveOutcome = (
  outcome: WeeklyActiveOutcome,
  receipt?: WeeklyCommandReceipt,
): Promise<string> => hashWeeklyJson(canonicalOutcome(outcome, receipt));

const outcomeJsonFor = (op: Operation): string | undefined => {
  if (
    op.entityType !== 'TASK' ||
    (op.actionType !== ActionType.TASK_SHARED_UPDATE &&
      op.actionType !== ActionType.TASK_SHARED_RESTORE)
  )
    return undefined;
  try {
    const payload = extractActionPayload(op.payload);
    if (op.actionType === ActionType.TASK_SHARED_RESTORE) {
      const restore = assertWeeklyRestoreOperation(op.actionType, payload, op);
      return restore?.requestId ? canonicalWeeklyJson(op.payload) : undefined;
    }
    const outcome = assertWeeklyActiveOperation(op.actionType, payload, op);
    if (outcome && outcome.origin !== 'native') {
      const receipt = readWeeklyCommandReceipt(payload['weeklyCommandReceipt']);
      if (receipt || !Object.hasOwn(payload, 'weeklyCommandReceipt')) {
        return canonicalOutcome(payload['weeklyOutcome'], receipt);
      }
    }
  } catch {
    // Unreadable operations can still follow the ordinary acknowledgement path.
  }
  return undefined;
};

export const fingerprintWeeklyRestoreOperation = (
  op: Operation,
): Promise<string> | undefined => {
  const json = outcomeJsonFor(op);
  return json === undefined ? undefined : hashWeeklyJson(json);
};

/** Freeze the actual outgoing payload before the encryption step wraps it. */
export const captureWeeklyUploadOutcomes = (
  ops: readonly SyncOperation[],
  entries: readonly OperationLogEntry[],
  clientId: string,
): ReadonlyMap<string, SentOutcome> => {
  const sent = new Map<string, SentOutcome>();
  for (const [index, actual] of ops.entries()) {
    const { op, seq, source } = entries[index];
    if (
      source !== 'local' ||
      actual.id !== op.id ||
      actual.clientId !== clientId ||
      op.clientId !== clientId ||
      ((op.actionType === ActionType.TASK_SHARED_RESTORE ||
        isReturnReasonUpdate(op.actionType, extractActionPayload(op.payload))) &&
        !sameOperationEnvelope(actual, op))
    )
      continue;
    const outcomeJson = outcomeJsonFor({ ...op, payload: actual.payload });
    if (outcomeJson !== undefined)
      sent.set(op.id, { opId: op.id, clientId, seq, outcomeJson });
  }
  return sent;
};

export const acceptWeeklyUploadOutcomes = async (
  sent: ReadonlyMap<string, SentOutcome>,
  chunk: readonly SyncOperation[],
  response: OpUploadResponse,
): Promise<WeeklyUploadAcknowledgements> => {
  const proofs = new Map<number, Acknowledgement>();
  // Cached responses may name an earlier upload. Duplicate recovery has its own proof path.
  if (response.deduplicated) return proofs;

  const confirmedAt = Date.now();
  const acceptedIds = new Set(
    response.results.filter(({ accepted }) => accepted).map(({ opId }) => opId),
  );
  await Promise.all(
    chunk.map(async ({ id }) => {
      const outcome = sent.get(id);
      if (!outcome || !acceptedIds.has(id)) return;
      const { opId, clientId, seq, outcomeJson } = outcome;
      try {
        const outcomeSha256 = await hashWeeklyJson(outcomeJson);
        proofs.set(seq, {
          sent: outcome,
          proof: { opId, clientId, seq, outcomeSha256, confirmedAt },
        });
      } catch {
        // If hashing is unavailable, the ordinary sync marker can still be committed.
      }
    }),
  );
  return proofs;
};

const isLocalAcknowledgement = (entry: StoredOperationLogEntry): boolean =>
  entry.source === 'local' &&
  entry.rejectedAt === undefined &&
  entry.reducerRejectedAt === undefined;

export const attachWeeklyExactUpload = (
  entry: StoredOperationLogEntry,
  acknowledgement: Acknowledgement | undefined,
): void => {
  if (!acknowledgement || entry.weeklyExactUpload || !isLocalAcknowledgement(entry))
    return;
  const { sent, proof } = acknowledgement;
  const { op } = decodeStoredEntry(entry);
  if (
    sent.seq === entry.seq &&
    sent.opId === op.id &&
    sent.clientId === op.clientId &&
    sent.outcomeJson === outcomeJsonFor(op)
  ) {
    entry.weeklyExactUpload = proof;
  }
};

export const readRowWeeklyExactUpload = async (
  entry: StoredOperationLogEntry | undefined,
): Promise<WeeklyExactUpload | undefined> => {
  const proof = entry?.weeklyExactUpload;
  if (!entry || !proof || entry.syncedAt === undefined || !isLocalAcknowledgement(entry))
    return undefined;
  const { op } = decodeStoredEntry(entry);
  if (entry.seq !== proof.seq || op.id !== proof.opId || op.clientId !== proof.clientId)
    return undefined;
  const json = outcomeJsonFor(op);
  if (json === undefined) return undefined;
  try {
    return (await hashWeeklyJson(json)) === proof.outcomeSha256 ? proof : undefined;
  } catch {
    return undefined;
  }
};
