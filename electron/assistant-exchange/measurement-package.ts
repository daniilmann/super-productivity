import { randomUUID } from 'node:crypto';
import { MAX_TURN_BYTES } from './assistant-binding';
import { hasOnlyFields } from './dialogue-response';
import {
  measurementRowsMatch,
  mergeMeasurementReceipt,
  receiptFor,
} from './measurement-model';
import type {
  AssistantMeasurementConsent,
  AssistantMeasurementPorts,
  AssistantMeasurementPreview,
  AssistantMeasurementReceipt,
  AssistantMeasurementReview,
  AssistantReviewAction,
  AssistantMeasurementRow,
  AssistantMeasurementScope,
  AssistantMeasurementSnapshot,
  AssistantVerifiedMeasurement,
} from './measurement-model';

export * from './measurement-model';

interface PendingPackage {
  readonly shown: AssistantMeasurementPreview;
  readonly snapshots: ReadonlyMap<string, AssistantMeasurementSnapshot>;
  readonly wipeBytes: string | undefined;
  readonly reserved: AssistantMeasurementConsent['rows'];
}

interface MeasurementPackage {
  available: boolean;
  preview: (choices: unknown) => Promise<AssistantMeasurementPreview | undefined>;
  apply: (preview: unknown) => Promise<AssistantMeasurementReceipt[] | undefined>;
  status: (attemptId: string) => Promise<AssistantMeasurementReceipt | undefined>;
  review: (
    proposalId: string,
    action: AssistantReviewAction,
  ) => Promise<AssistantMeasurementReview | undefined>;
  checkDecision: (proposalId: string) => Promise<AssistantMeasurementReview | undefined>;
  invalidate: () => void;
  listAttempts: () => AssistantMeasurementReceipt[];
  restoreReceipts: (receipts: readonly AssistantMeasurementReceipt[]) => void;
}

interface Attempt {
  result: AssistantMeasurementReceipt;
}

export const createMeasurementPackage = (
  scope: AssistantMeasurementScope,
  ports: AssistantMeasurementPorts,
  offered: Map<string, AssistantVerifiedMeasurement>,
  isLive: () => boolean,
): MeasurementPackage => {
  const {
    validateMeasurementChoice,
    readMeasurementSnapshot,
    prepareMeasurement,
    releaseMeasurement,
    applyMeasurement,
    readMeasurementAttempt,
  } = ports;
  const attempts = new Map<string, Attempt>();
  const attemptedProposals = new Set<string>();
  const reviewing = new Set<string>();
  let reviewEpoch = 0;
  const consumed = new Map<
    string,
    { shown: AssistantMeasurementPreview; attempts: Attempt[] }
  >();
  let pending: PendingPackage | undefined;
  let revision = 0;
  let checking = false;

  const invalidate = (): void => {
    revision++;
    pending?.reserved.forEach(({ attemptId }) => releaseMeasurement?.(attemptId));
    pending = undefined;
  };

  const review: MeasurementPackage['review'] = async (proposalId, action) => {
    const row = offered.get(proposalId);
    if (
      !row ||
      !ports.reviewMeasurement ||
      !isLive() ||
      ports.canWriteMeasurement?.(row.krRef) === false ||
      checking ||
      reviewing.has(proposalId) ||
      attemptedProposals.has(proposalId) ||
      (action === 'reconsider'
        ? row.review !== 'deferred' || !!row.reconsiderBlocked
        : row.review !== undefined &&
          !(row.review === 'reconsidered' && action === 'rejected'))
    )
      return undefined;
    invalidate();
    reviewing.add(proposalId);
    const epoch = reviewEpoch;
    const isCurrent = (): boolean => isLive() && epoch === reviewEpoch;
    try {
      const result = await ports.reviewMeasurement(scope, proposalId, action, isCurrent);
      if (!result || !isLive()) return undefined;
      // Detaching the selection leaves the original C1 and its readback alive.
      if (result === 'reconsidered' && !isCurrent()) return undefined;
      const latest = offered.get(proposalId);
      const resolved =
        result === 'unknown' && latest?.review && latest !== row ? latest.review : result;
      offered.set(proposalId, { ...row, ...latest, review: resolved });
      return resolved;
    } catch {
      return undefined;
    } finally {
      reviewing.delete(proposalId);
    }
  };

  const checkDecision: MeasurementPackage['checkDecision'] = async (proposalId) => {
    const row = offered.get(proposalId);
    if (!row || !isLive()) return undefined;
    if (row.review === 'rejected' || row.review === 'deferred') return row.review;
    if (row.review !== 'unknown' && !reviewing.has(proposalId)) return undefined;
    const verified = await ports.checkMeasurementDecision?.(scope, proposalId);
    if (!isLive()) return undefined;
    const latest = offered.get(proposalId);
    if (verified && latest && (latest === row || latest.review === 'unknown'))
      offered.set(proposalId, { ...latest, review: verified });
    return verified ?? (latest?.review === 'unknown' ? undefined : latest?.review);
  };

  const readSnapshot = async (
    krRef: string,
  ): Promise<AssistantMeasurementSnapshot | undefined> => {
    if (!isLive()) return undefined;
    try {
      const current = await readMeasurementSnapshot?.({ ...scope }, krRef);
      // A wipe observation belongs to the line even if the KR bytes are unusable.
      if (!current) return undefined;
      const { bytes, wipeBytes } = current;
      if (wipeBytes === undefined || typeof wipeBytes === 'string')
        return { bytes, wipeBytes };
    } catch {
      // An unavailable snapshot cannot authorize a measurement.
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
    if (!Array.isArray(input) || !input.length || input.length > offered.size)
      return undefined;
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
      if (
        !proposal ||
        ports.canWriteMeasurement?.(proposal.krRef) === false ||
        reviewing.has(choice.proposalId) ||
        (proposal.review !== undefined && proposal.review !== 'reconsidered')
      ) {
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
    const reserved: AssistantMeasurementConsent['rows'][number][] = [];
    for (const row of rows) {
      const attemptId = randomUUID();
      const snapshot = snapshots.get(row.krRef);
      let preparedDigest: string | undefined;
      try {
        if (prepareMeasurement && snapshot) {
          preparedDigest = await prepareMeasurement({
            ...row,
            attemptId,
            scope,
            snapshot,
          });
        }
      } catch {
        // The current preview must be complete before it can be shown.
      }
      reserved.push({ ...row, attemptId, ...(preparedDigest && { preparedDigest }) });
      if (!isCurrent() || (prepareMeasurement && !preparedDigest)) {
        reserved.forEach((item) => releaseMeasurement?.(item.attemptId));
        return undefined;
      }
    }
    pending = { shown, snapshots, wipeBytes, reserved };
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
      return measurementRowsMatch(prior.shown, input)
        ? Promise.all(
            prior.attempts.map(
              async ({ result }) => (await status(result.attemptId)) ?? { ...result },
            ),
          )
        : undefined;
    }
    const exact = pending;
    if (!exact || exact.shown.bindingId !== bindingId) {
      return undefined;
    }
    if (!measurementRowsMatch(exact.shown, input)) {
      invalidate();
      return undefined;
    }
    pending = undefined;
    const version = ++revision;
    const consent = { bindingId, atUtc: new Date().toISOString(), rows: exact.reserved };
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
      exact.reserved.forEach(({ attemptId }) => releaseMeasurement?.(attemptId));
      return undefined;
    }
    const batch: Attempt[] = [];
    const replies: Promise<void>[] = [];
    for (const { attemptId, proposalId, krRef, approvedValue } of exact.reserved) {
      const row = { proposalId, krRef, approvedValue };
      const snapshot = exact.snapshots.get(row.krRef);
      const live = current.get(row.krRef);
      if (
        !stillAdmitted() ||
        ports.canWriteMeasurement?.(row.krRef) === false ||
        !snapshot ||
        snapshot.bytes !== live?.bytes ||
        attemptedProposals.has(row.proposalId)
      ) {
        releaseMeasurement?.(attemptId);
        continue;
      }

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
            reply = await applyMeasurement(
              {
                ...row,
                scope: { ...scope },
                attemptId,
                snapshot: { ...snapshot },
              },
              consent,
            );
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
    if (attempt.result === before && (reply || before.status === 'pending')) {
      attempt.result = mergeMeasurementReceipt(before, receiptFor(before, reply));
    }
    return { ...attempt.result };
  };

  const listAttempts = (): AssistantMeasurementReceipt[] =>
    Array.from(attempts.values(), ({ result }) => ({ ...result }));

  return {
    available,
    preview,
    apply,
    status,
    review,
    checkDecision,
    invalidate: () => {
      reviewEpoch++;
      invalidate();
    },
    listAttempts,
    restoreReceipts: (receipts) => {
      for (const receipt of receipts) {
        attemptedProposals.add(receipt.proposalId);
        const previous = attempts.get(receipt.attemptId);
        if (previous) previous.result = mergeMeasurementReceipt(previous.result, receipt);
        else attempts.set(receipt.attemptId, { result: receipt });
      }
    },
  };
};
