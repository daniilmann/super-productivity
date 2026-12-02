import {
  hasWeeklyRestoreOutcome,
  WeeklyRestoreReplayError,
} from '../../features/tasks/weekly-planning/weekly-restore-action';
import type { RestoreApplication } from '../../features/tasks/weekly-planning/weekly-restore-plan';
import {
  ActionType,
  extractActionPayload,
  type Operation,
} from '../core/operation.types';
import { encodeOperation } from './compact/operation-codec.service';
import { STORE_NAMES } from './db-keys.const';
import type { OpLogTx } from './op-log-db-adapter';
import {
  decodeStoredEntry,
  type StoredOperationLogEntry,
} from './operation-log-store-rows';

export const RESTORE_PARTS = ['young', 'old'] as const;
export type RestorePart = (typeof RESTORE_PARTS)[number];
const RESTORE_EVIDENCE_PREFIX = 'weekly_restore:';

export type RestoreArchiveReplay =
  | { op: Operation; mode: 'checkpoint' }
  | { op: Operation; mode: 'direct'; application: RestoreApplication };

export interface RestoreEvidence {
  opId: string;
  clientId: string;
  fingerprint: string;
  seq: number | null;
  application: RestoreApplication;
  completed: Record<RestorePart, boolean>;
}

interface RestoreIdentity {
  key: string;
  bytes: string;
  fingerprint: string;
}

export const invalidRestoreEvidence = (): WeeklyRestoreReplayError =>
  new WeeklyRestoreReplayError('weeklyRestoreInvalidEvidence');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isValidId = (id: string): boolean =>
  id.length > 0 && !Object.hasOwn(Object.prototype, id);

const validArchiveResult = (change: unknown, input: unknown): boolean => {
  if (
    !isRecord(change) ||
    !isRecord(input) ||
    typeof input.listed !== 'boolean' ||
    (input.fingerprint !== null && typeof input.fingerprint !== 'string')
  )
    return false;
  return (
    change.kind === 'keep' ||
    (change.kind === 'remove' &&
      input.listed &&
      typeof change.expectedFingerprint === 'string' &&
      change.expectedFingerprint === input.fingerprint)
  );
};

const validParticipant = (id: string, result: unknown, inputs: unknown): boolean => {
  if (!isRecord(result) || !isRecord(inputs) || !isRecord(result.active)) return false;
  const { active, status } = result;
  if (status === 'unresolved' || status === 'superseded' || status === 'alreadyApplied') {
    if (
      active.kind !== 'keep' ||
      !RESTORE_PARTS.every(
        (part) => isRecord(result[part]) && result[part].kind === 'keep',
      )
    )
      return false;
  } else if (status !== 'applied') {
    return false;
  }
  return (
    (active.kind === 'keep' ||
      (active.kind === 'set' && isRecord(active.task) && active.task.id === id)) &&
    RESTORE_PARTS.every((part) => validArchiveResult(result[part], inputs[part]))
  );
};

const validApplication = (value: unknown): value is RestoreApplication => {
  if (
    !isRecord(value) ||
    typeof value.rootId !== 'string' ||
    !isRecord(value.byId) ||
    !isRecord(value.archiveInputs) ||
    !Object.hasOwn(value.byId, value.rootId)
  )
    return false;
  const { byId, archiveInputs } = value;
  return (
    Object.keys(archiveInputs).length === Object.keys(byId).length &&
    Object.entries(byId).every(
      ([id, result]) =>
        isValidId(id) &&
        Object.hasOwn(archiveInputs, id) &&
        validParticipant(id, result, archiveInputs[id]),
    )
  );
};

const acceptedRestorePayload = (
  op: Operation,
): { weeklyOutcome: unknown } | undefined => {
  if (op.actionType !== ActionType.TASK_SHARED_RESTORE) return undefined;
  const payload = extractActionPayload(op.payload);
  return hasWeeklyRestoreOutcome(payload) ? payload : undefined;
};

const matchesAcceptedParticipants = (
  op: Operation,
  application: RestoreApplication,
): boolean => {
  const plan = acceptedRestorePayload(op)?.weeklyOutcome;
  if (
    !isRecord(plan) ||
    plan.rootId !== application.rootId ||
    !Array.isArray(plan.participants)
  )
    return false;

  const ids = new Set(Object.keys(application.byId));
  return (
    plan.participants.every(
      (participant: unknown) =>
        isRecord(participant) &&
        isRecord(participant.task) &&
        typeof participant.task.id === 'string' &&
        ids.delete(participant.task.id),
    ) && ids.size === 0
  );
};

// The compact codec fixes the persisted operation envelope. Sort JSON object keys
// so the same accepted bytes have the same digest after a cold decode.
const canonicalOperation = (op: Operation): string =>
  JSON.stringify(encodeOperation(op), (_key, value: unknown): unknown =>
    isRecord(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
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

export const createRestoreEvidence = (
  op: Operation,
  { fingerprint }: RestoreIdentity,
  application: RestoreApplication,
): RestoreEvidence => {
  if (!validApplication(application) || !matchesAcceptedParticipants(op, application))
    throw invalidRestoreEvidence();
  return {
    opId: op.id,
    clientId: op.clientId,
    fingerprint,
    seq: null,
    application,
    completed: { young: false, old: false },
  };
};

export const requireRestoreEvidence = (
  value: unknown,
  op: Operation,
  { fingerprint }: RestoreIdentity,
): RestoreEvidence => {
  if (value === undefined)
    throw new WeeklyRestoreReplayError('weeklyRestoreResultMissing');
  if (
    !isRecord(value) ||
    typeof value.opId !== 'string' ||
    typeof value.clientId !== 'string' ||
    typeof value.fingerprint !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.fingerprint) ||
    (value.seq !== null &&
      (typeof value.seq !== 'number' ||
        !Number.isSafeInteger(value.seq) ||
        value.seq < 1)) ||
    !validApplication(value.application) ||
    !isRecord(value.completed) ||
    typeof value.completed.young !== 'boolean' ||
    typeof value.completed.old !== 'boolean' ||
    (value.completed.old && !value.completed.young)
  )
    throw invalidRestoreEvidence();
  if (
    value.opId !== op.id ||
    value.clientId !== op.clientId ||
    value.fingerprint !== fingerprint
  ) {
    throw new WeeklyRestoreReplayError('weeklyRestoreEvidenceMismatch');
  }
  if (!matchesAcceptedParticipants(op, value.application)) throw invalidRestoreEvidence();
  return {
    opId: value.opId,
    clientId: value.clientId,
    fingerprint: value.fingerprint,
    seq: value.seq,
    application: value.application,
    completed: { young: value.completed.young, old: value.completed.old },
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

export const isAppliedWeeklyRestore = (row: StoredOperationLogEntry): boolean => {
  if (row.applicationStatus !== 'applied' || row.source !== 'remote') return false;
  return acceptedRestorePayload(decodeStoredEntry(row).op) !== undefined;
};

export const clearOperationsAndRestoreEvidence = async (tx: OpLogTx): Promise<void> => {
  await tx.clear(STORE_NAMES.OPS);
  await tx.iterate(STORE_NAMES.META, {}, (_value, key) =>
    typeof key === 'string' && key.startsWith(RESTORE_EVIDENCE_PREFIX)
      ? 'delete'
      : 'continue',
  );
};

interface StagedRestore {
  identity: RestoreIdentity;
  evidence: RestoreEvidence;
}

// The existing checkpoint callback carries the same operation objects from the
// winning bulk dispatch. Stage only for that callback and never on the op itself.
const stagedRestores = new WeakMap<Operation, StagedRestore>();

export const withStagedRestores = async (
  ops: readonly Operation[],
  results: ReadonlyMap<string, RestoreApplication>,
  checkpoint: () => void | Promise<void>,
): Promise<void> => {
  const staged = await Promise.all(
    ops.flatMap((op) => {
      const application = results.get(op.id);
      return application ? [stageRestore(op, application)] : [];
    }),
  );
  if (staged.some(([op]) => stagedRestores.has(op))) throw invalidRestoreEvidence();
  for (const [op, result] of staged) stagedRestores.set(op, result);
  try {
    await checkpoint();
  } finally {
    for (const [op] of staged) stagedRestores.delete(op);
  }
};

export const hasStagedRestore = (op: Operation): boolean => stagedRestores.has(op);

const stageRestore = async (
  op: Operation,
  result: RestoreApplication,
): Promise<[Operation, StagedRestore]> => {
  try {
    const identity = await identifyRestore(op);
    return [op, { identity, evidence: createRestoreEvidence(op, identity, result) }];
  } catch {
    throw invalidRestoreEvidence();
  }
};

export const persistStagedRestore = (
  tx: OpLogTx,
  op: Operation,
  row: StoredOperationLogEntry,
): Promise<void> | undefined => {
  const staged = stagedRestores.get(op);
  if (!staged) return undefined;
  return persistRestoreCheckpoint(tx, op, row, staged);
};

type UnsequencedRow = Omit<StoredOperationLogEntry, 'seq'>;
type AppendRow = (row: UnsequencedRow) => Promise<number>;

export const add = (
  tx: OpLogTx,
  op: Operation,
  row: UnsequencedRow,
  append: AppendRow,
): Promise<number> => {
  const staged = stagedRestores.get(op);
  if (!staged) return append(row);
  return appendStagedRestore(tx, op, row, staged, append);
};

const appendStagedRestore = async (
  tx: OpLogTx,
  op: Operation,
  row: UnsequencedRow,
  staged: StagedRestore,
  append: AppendRow,
): Promise<number> => {
  const pending = { ...row, applicationStatus: 'archive_pending' } as const;
  const seq = await append(pending);
  await persistRestoreCheckpoint(tx, op, { ...pending, seq }, staged);
  return seq;
};

const persistRestoreCheckpoint = async (
  tx: OpLogTx,
  op: Operation,
  row: StoredOperationLogEntry,
  { identity, evidence }: StagedRestore,
): Promise<void> => {
  try {
    assertRestoreRow(row, identity);
    const previous = await tx.get<unknown>(STORE_NAMES.META, identity.key);
    if (previous !== undefined) {
      const existing = requireRestoreEvidence(previous, op, identity);
      // Standalone replay cannot prove a reducer checkpoint. Preserve any
      // result that has already been bound to a checkpoint.
      if (existing.seq !== null)
        throw new WeeklyRestoreReplayError('weeklyRestoreEvidenceMismatch');
    }
    await tx.put(STORE_NAMES.META, { ...evidence, seq: row.seq }, identity.key);
  } catch (error) {
    if (error instanceof WeeklyRestoreReplayError) throw error;
    throw new WeeklyRestoreReplayError('weeklyRestoreArchiveUnavailable');
  }
};
