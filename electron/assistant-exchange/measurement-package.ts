import { randomUUID } from 'node:crypto';
import { assistantScope, MAX_TURN_BYTES } from './assistant-binding';
import type { AssistantRecipient, AssistantScope } from './consent-broker';
import type { AssistantDialogueRuntime } from './dialogue-api';
import {
  hasOnlyFields,
  type AssistantMeasurement,
  type AssistantQuoteRef,
} from './dialogue-response';

export interface AssistantVerifiedMeasurement {
  readonly proposalId: string;
  readonly turnId: string;
  readonly krRef: string;
  readonly quoteRef: Readonly<AssistantQuoteRef>;
  readonly value: number;
}

export type AssistantMeasurementScope = Readonly<AssistantScope> & {
  readonly lineId: string;
};

export interface AssistantMeasurementSnapshot {
  readonly bytes: string;
  readonly wipeBytes: string | undefined;
}

export interface AssistantMeasurementChoice {
  readonly proposalId: string;
  readonly approvedValue: string;
}

export interface AssistantMeasurementRow extends AssistantMeasurementChoice {
  readonly krRef: string;
}

export interface AssistantMeasurementPreview {
  readonly bindingId: string;
  readonly rows: readonly AssistantMeasurementRow[];
}

export interface AssistantMeasurementRequest extends AssistantMeasurementRow {
  readonly scope: AssistantMeasurementScope;
  readonly attemptId: string;
  readonly snapshot: AssistantMeasurementSnapshot;
}

export interface AssistantMeasurementReceipt {
  readonly proposalId: string;
  readonly attemptId: string;
  readonly status: 'pending' | 'unknown';
}

export interface AssistantMeasurementPorts {
  /** Read-only preflight for the exact decision. */
  validateMeasurementChoice?: (
    scope: AssistantMeasurementScope,
    proposalId: string,
    approvedValue: string,
  ) => Promise<boolean>;
  readMeasurementSnapshot?: (
    scope: AssistantMeasurementScope,
    krRef: string,
  ) => Promise<AssistantMeasurementSnapshot | undefined>;
  applyMeasurement?: (
    request: AssistantMeasurementRequest,
  ) => Promise<AssistantMeasurementReceipt | undefined>;
  readMeasurementAttempt?: (
    scope: AssistantMeasurementScope,
    attemptId: string,
  ) => Promise<AssistantMeasurementReceipt | undefined>;
}

interface PendingPackage {
  readonly shown: AssistantMeasurementPreview;
  readonly snapshots: ReadonlyMap<string, AssistantMeasurementSnapshot>;
  readonly wipeBytes: string | undefined;
}

interface MeasurementPackage {
  available: boolean;
  preview: (choices: unknown) => Promise<AssistantMeasurementPreview | undefined>;
  apply: (preview: unknown) => Promise<AssistantMeasurementReceipt[] | undefined>;
  status: (attemptId: string) => Promise<AssistantMeasurementReceipt | undefined>;
  invalidate: () => void;
  listAttempts: () => AssistantMeasurementReceipt[];
}

interface Attempt {
  result: AssistantMeasurementReceipt;
}

const rowsMatch = (expected: AssistantMeasurementPreview, shown: unknown): boolean => {
  if (
    !hasOnlyFields(shown, ['bindingId', 'rows']) ||
    shown.bindingId !== expected.bindingId ||
    !Array.isArray(shown.rows) ||
    shown.rows.length !== expected.rows.length ||
    Object.keys(shown.rows).length !== shown.rows.length
  ) {
    return false;
  }
  const rows: unknown[] = shown.rows;
  return expected.rows.every(({ proposalId, approvedValue, krRef }, index) => {
    const row = rows[index];
    return (
      hasOnlyFields(row, ['proposalId', 'approvedValue', 'krRef']) &&
      row.proposalId === proposalId &&
      row.approvedValue === approvedValue &&
      row.krRef === krRef
    );
  });
};

const receiptFor = (
  { proposalId, attemptId }: AssistantMeasurementReceipt,
  receipt: AssistantMeasurementReceipt | undefined,
): AssistantMeasurementReceipt => ({
  proposalId,
  attemptId,
  status:
    receipt?.proposalId === proposalId &&
    receipt.attemptId === attemptId &&
    receipt.status === 'pending'
      ? 'pending'
      : 'unknown',
});

export const measurementScope = ({
  profileId,
  generation,
  lineId,
}: AssistantScope): AssistantMeasurementScope | undefined =>
  typeof lineId === 'string' && lineId.trim()
    ? { profileId, generation, lineId }
    : undefined;

export const registerMeasurementOffer = async (
  ports: Pick<AssistantDialogueRuntime, 'registerOffered'>,
  surfaceScope: AssistantScope,
  turnId: string,
  { providerId, model }: AssistantRecipient,
  { krRef, quoteRef, value }: AssistantMeasurement,
): Promise<AssistantVerifiedMeasurement | undefined> => {
  const scope = measurementScope(surfaceScope);
  const proposalId = await ports.registerOffered(
    {
      turnId,
      krRef,
      quoteRef: { ...quoteRef },
      value,
      agent: { providerId, model },
      offeredAtUtc: new Date().toISOString(),
    },
    scope ?? assistantScope(surfaceScope),
  );
  return scope && typeof proposalId === 'string' && proposalId.trim()
    ? { proposalId, turnId, krRef, quoteRef: { ...quoteRef }, value }
    : undefined;
};

export const createMeasurementPackage = (
  scope: AssistantMeasurementScope,
  ports: AssistantMeasurementPorts,
  offered: ReadonlyMap<string, AssistantVerifiedMeasurement>,
  isLive: () => boolean,
): MeasurementPackage => {
  const {
    validateMeasurementChoice,
    readMeasurementSnapshot,
    applyMeasurement,
    readMeasurementAttempt,
  } = ports;
  const attempts = new Map<string, Attempt>();
  const attemptedProposals = new Set<string>();
  const consumed = new Map<
    string,
    { shown: AssistantMeasurementPreview; attempts: Attempt[] }
  >();
  let pending: PendingPackage | undefined;
  let revision = 0;
  let checking = false;

  const invalidate = (): void => {
    revision++;
    pending = undefined;
  };

  const readSnapshot = async (
    krRef: string,
  ): Promise<AssistantMeasurementSnapshot | undefined> => {
    if (!isLive()) {
      return undefined;
    }
    try {
      const current = await readMeasurementSnapshot?.({ ...scope }, krRef);
      // A wipe observation belongs to the line even if the KR bytes are unusable.
      if (
        current &&
        (current.wipeBytes === undefined || typeof current.wipeBytes === 'string')
      ) {
        return { bytes: current.bytes, wipeBytes: current.wipeBytes };
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const readSnapshots = async (
    rows: readonly AssistantMeasurementRow[],
  ): Promise<Map<string, AssistantMeasurementSnapshot | undefined>> =>
    new Map(
      await Promise.all(
        Array.from(
          new Set(rows.map(({ krRef }) => krRef)),
          async (krRef) => [krRef, await readSnapshot(krRef)] as const,
        ),
      ),
    );

  const readRows = (input: unknown): AssistantMeasurementRow[] | undefined => {
    if (!Array.isArray(input) || !input.length || input.length > offered.size) {
      return undefined;
    }
    const rows: AssistantMeasurementRow[] = [];
    const seen = new Set<string>();
    const choices: unknown[] = input;
    for (const choice of choices) {
      if (
        !hasOnlyFields(choice, ['proposalId', 'approvedValue']) ||
        typeof choice.proposalId !== 'string' ||
        typeof choice.approvedValue !== 'string' ||
        !choice.approvedValue.trim() ||
        Buffer.byteLength(choice.approvedValue) > MAX_TURN_BYTES ||
        seen.has(choice.proposalId) ||
        attemptedProposals.has(choice.proposalId)
      ) {
        return undefined;
      }
      const proposal = offered.get(choice.proposalId);
      if (!proposal) {
        return undefined;
      }
      seen.add(proposal.proposalId);
      rows.push({
        proposalId: proposal.proposalId,
        krRef: proposal.krRef,
        approvedValue: choice.approvedValue,
      });
    }
    return rows;
  };

  const available =
    typeof validateMeasurementChoice === 'function' &&
    !!(readMeasurementSnapshot && applyMeasurement && readMeasurementAttempt);

  const preview = async (
    input: unknown,
  ): Promise<AssistantMeasurementPreview | undefined> => {
    if (!available || checking || !isLive()) {
      return undefined;
    }
    invalidate();
    const version = revision;
    const isCurrent = (): boolean => isLive() && revision === version;
    const rows = readRows(input);
    if (!rows) {
      return undefined;
    }

    try {
      for (const { proposalId, approvedValue } of rows) {
        if (!isCurrent()) {
          return undefined;
        }
        const valid: unknown = await validateMeasurementChoice(
          { ...scope },
          proposalId,
          approvedValue,
        );
        if (!isCurrent() || valid !== true) {
          return undefined;
        }
      }
    } catch {
      return undefined;
    }

    const current = await readSnapshots(rows);
    if (!isCurrent()) {
      return undefined;
    }
    const wipeBytes = current.values().next().value?.wipeBytes;
    const snapshots = new Map<string, AssistantMeasurementSnapshot>();
    for (const [krRef, snapshot] of current) {
      if (
        !snapshot ||
        typeof snapshot.bytes !== 'string' ||
        snapshot.bytes.length === 0 ||
        snapshot.wipeBytes !== wipeBytes
      ) {
        return undefined;
      }
      snapshots.set(krRef, snapshot);
    }
    const shown = { bindingId: randomUUID(), rows };
    pending = { shown, snapshots, wipeBytes };
    return structuredClone(shown);
  };

  const apply = async (
    input: unknown,
  ): Promise<AssistantMeasurementReceipt[] | undefined> => {
    if (!applyMeasurement || !isLive() || !hasOnlyFields(input, ['bindingId', 'rows'])) {
      return undefined;
    }
    const { bindingId } = input;
    if (typeof bindingId !== 'string') {
      return undefined;
    }
    const prior = consumed.get(bindingId);
    if (prior) {
      return rowsMatch(prior.shown, input)
        ? prior.attempts.map(({ result }) => ({ ...result }))
        : undefined;
    }
    const exact = pending;
    if (!exact || exact.shown.bindingId !== bindingId) {
      return undefined;
    }
    invalidate();
    if (!rowsMatch(exact.shown, input)) {
      return undefined;
    }

    const version = revision;
    checking = true;
    const current = await readSnapshots(exact.shown.rows).finally(() => {
      checking = false;
    });
    const stillAdmitted = (): boolean => isLive() && revision === version;
    if (
      !stillAdmitted() ||
      Array.from(current.values()).some(
        (snapshot) => snapshot !== undefined && snapshot.wipeBytes !== exact.wipeBytes,
      )
    ) {
      return undefined;
    }
    const batch: Attempt[] = [];
    const replies: Promise<void>[] = [];
    for (const row of exact.shown.rows) {
      if (!stillAdmitted()) {
        break;
      }
      const snapshot = exact.snapshots.get(row.krRef);
      const live = current.get(row.krRef);
      if (
        !snapshot ||
        snapshot.bytes !== live?.bytes ||
        attemptedProposals.has(row.proposalId)
      ) {
        continue;
      }

      const attemptId = randomUUID();
      const result = {
        proposalId: row.proposalId,
        attemptId,
        status: 'pending',
      } as const;
      const attempt: Attempt = { result };
      attemptedProposals.add(row.proposalId);
      attempts.set(attemptId, attempt);
      batch.push(attempt);
      replies.push(
        (async () => {
          let reply: AssistantMeasurementReceipt | undefined;
          try {
            reply = await applyMeasurement({
              ...row,
              scope: { ...scope },
              attemptId,
              snapshot: { ...snapshot },
            });
          } catch {
            // A lost reply leaves the effect unknown. The attempt remains spent.
          }
          attempt.result = receiptFor(result, reply);
        })(),
      );
    }

    if (!batch.length) {
      return undefined;
    }
    consumed.set(bindingId, { shown: exact.shown, attempts: batch });
    await Promise.all(replies);
    return isLive() ? batch.map(({ result }) => ({ ...result })) : undefined;
  };

  const status = async (
    attemptId: string,
  ): Promise<AssistantMeasurementReceipt | undefined> => {
    const attempt = attempts.get(attemptId);
    if (!attempt || !readMeasurementAttempt || !isLive()) {
      return undefined;
    }
    const before = attempt.result;
    let reply: AssistantMeasurementReceipt | undefined;
    try {
      reply = await readMeasurementAttempt({ ...scope }, attemptId);
    } catch {
      // The previous ID remains the only readback key.
    }
    if (!isLive()) {
      return undefined;
    }
    if (attempt.result === before) {
      attempt.result = receiptFor(before, reply);
    }
    return { ...attempt.result };
  };

  const listAttempts = (): AssistantMeasurementReceipt[] =>
    Array.from(attempts.values(), ({ result }) => ({ ...result }));

  return { available, preview, apply, status, invalidate, listAttempts };
};
