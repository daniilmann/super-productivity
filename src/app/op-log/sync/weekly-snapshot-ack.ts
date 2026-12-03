import {
  assertWeeklyActiveOperation,
  compareWeeklyActiveSave,
  isReceiptedWeeklyOutcome,
} from '../../features/tasks/weekly-planning/weekly-active-outcome';
import {
  canonicalWeeklyJson,
  readWeeklyCommandReceipt,
} from '../../features/tasks/weekly-planning/weekly-command-receipt';
import { WEEKLY_TASK_PLUGIN_ID } from '../../plugins/weekly-task-message';
import {
  ActionType,
  extractActionPayload,
  type OperationLogEntry,
} from '../core/operation.types';
import {
  canonicalOutcome,
  recordAcknowledgement,
  type Acknowledgement,
  type SentOutcome,
  type WeeklyUploadAcknowledgements,
} from '../persistence/weekly-exact-upload';
import type {
  OperationSyncCapable,
  SnapshotUploadResponse,
} from '../sync-providers/provider.interface';
import type { OperationEncryptionService } from './operation-encryption.service';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readTasks = (
  data: unknown,
): { ids: ReadonlySet<unknown>; entities: Record<string, unknown> } | undefined => {
  if (!isRecord(data) || !Array.isArray(data['ids']) || !isRecord(data['entities']))
    return undefined;
  return { ids: new Set<unknown>(data['ids']), entities: data['entities'] };
};

const captureCandidates = (
  snapshot: OperationLogEntry,
  state: Record<string, unknown>,
  entries: readonly OperationLogEntry[],
): SentOutcome[] => {
  const active = readTasks(state['task']);
  const young =
    isRecord(state['archiveYoung']) && readTasks(state['archiveYoung']['task']);
  const old = isRecord(state['archiveOld']) && readTasks(state['archiveOld']['task']);
  if (!active || !young || !old) return [];

  const candidates: SentOutcome[] = [];
  for (const { op, seq, source, rejectedAt, reducerRejectedAt } of entries) {
    if (
      source !== 'local' ||
      seq >= snapshot.seq ||
      op.clientId !== snapshot.op.clientId ||
      op.actionType !== ActionType.TASK_SHARED_UPDATE ||
      rejectedAt !== undefined ||
      reducerRejectedAt !== undefined
    )
      continue;

    try {
      const payload = extractActionPayload(op.payload);
      const receipt = readWeeklyCommandReceipt(payload['weeklyCommandReceipt']);
      if (receipt?.pluginId !== WEEKLY_TASK_PLUGIN_ID) continue;
      const outcome = assertWeeklyActiveOperation(op.actionType, payload, op);
      if (
        !isReceiptedWeeklyOutcome(outcome) ||
        (outcome.kind !== 'plan' && outcome.kind !== 'setPriority')
      )
        continue;

      const { taskId } = outcome;
      if (
        !active.ids.has(taskId) ||
        !Object.hasOwn(active.entities, taskId) ||
        young.ids.has(taskId) ||
        Object.hasOwn(young.entities, taskId) ||
        old.ids.has(taskId) ||
        Object.hasOwn(old.entities, taskId)
      )
        continue;

      const task = active.entities[taskId];
      if (
        !isRecord(task) ||
        task['id'] !== taskId ||
        compareWeeklyActiveSave(outcome, task) !== 'current'
      )
        continue;
      candidates.push({
        opId: op.id,
        clientId: op.clientId,
        seq,
        outcomeJson: canonicalOutcome(payload['weeklyOutcome'], receipt),
      });
    } catch {
      // An unreadable row does not provide exact evidence for its weekly command.
    }
  }
  return candidates;
};

type SnapshotAcknowledgement = (
  sent: unknown,
  response: SnapshotUploadResponse,
  encryptKey: string | undefined,
  encryption: Pick<OperationEncryptionService, 'decryptPayload'>,
) => Promise<WeeklyUploadAcknowledgements | undefined>;

const sameSnapshotPayload = async (
  sent: unknown,
  stored: unknown,
  encryptKey: string | undefined,
  encryption: Pick<OperationEncryptionService, 'decryptPayload'>,
): Promise<boolean> => {
  if (!encryptKey) return canonicalWeeklyJson(sent) === canonicalWeeklyJson(stored);
  if (typeof sent !== 'string' || typeof stored !== 'string') return false;
  if (sent === stored) return true;
  // A retried upload can encrypt the same state with a fresh nonce.
  const [sentState, storedState] = await Promise.all([
    encryption.decryptPayload(sent, encryptKey),
    encryption.decryptPayload(stored, encryptKey),
  ]);
  return canonicalWeeklyJson(sentState) === canonicalWeeklyJson(storedState);
};

export const captureSnapshot = (
  provider: OperationSyncCapable,
  snapshot: OperationLogEntry,
  state: Record<string, unknown>,
  entries: readonly OperationLogEntry[],
): SnapshotAcknowledgement | undefined => {
  const { op } = snapshot;
  const snapshotType: string = op.opType;
  if (
    provider.providerMode !== 'superSyncOps' ||
    snapshotType !== 'SYNC_IMPORT' ||
    op.syncImportReason !== 'FORCE_UPLOAD'
  )
    return undefined;

  const candidates = captureCandidates(snapshot, state, entries);
  if (candidates.length === 0) return undefined;

  return async (sent, response, encryptKey, encryption) => {
    const { serverSeq } = response;
    if (
      !response.accepted ||
      serverSeq === undefined ||
      !Number.isSafeInteger(serverSeq) ||
      serverSeq <= 0
    )
      return undefined;

    try {
      // The upload can return the sequence of an earlier request with the same ID.
      // Read that row without advancing or applying the provider's download cursor.
      const { ops } = await provider.downloadOps(serverSeq - 1, undefined, 1);
      const row = ops.at(0);
      if (
        !row ||
        row.serverSeq !== serverSeq ||
        row.op.id !== op.id ||
        row.op.clientId !== op.clientId ||
        row.op.opType !== snapshotType ||
        row.op.entityType !== 'ALL' ||
        !!row.op.isPayloadEncrypted !== !!encryptKey ||
        !(await sameSnapshotPayload(sent, row.op.payload, encryptKey, encryption))
      )
        return undefined;

      const proofs = new Map<number, Acknowledgement>();
      const confirmedAt = Date.now();
      const proof = { opId: op.id, serverSeq };
      await Promise.all(
        candidates.map((candidate) =>
          recordAcknowledgement(proofs, candidate, confirmedAt, proof),
        ),
      );
      return proofs;
    } catch {
      // Missing readback evidence leaves the ordinary sync acknowledgement intact.
      return undefined;
    }
  };
};
