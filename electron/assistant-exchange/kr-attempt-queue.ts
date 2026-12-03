import { setTimeout as delay } from 'node:timers/promises';
import { CONFIRM_POLL_MS, CONFIRM_TIMEOUT_MS } from './kr-commit-flow';
import type { KrHostChannel } from './kr-host-channel';
import type { KrHostStatus } from './kr-host-protocol';
import type { KrReservation } from './kr-pair';
import {
  mergeMeasurementReceipt,
  type AssistantMeasurementReceipt,
} from './measurement-model';

interface Attempt {
  result: AssistantMeasurementReceipt;
  readonly reservation: KrReservation;
  checking?: Promise<void>;
}

interface KrAttemptQueue {
  get(attemptId: string): AssistantMeasurementReceipt | undefined;
  enqueue(
    proposalId: string,
    attemptId: string,
    reservation: KrReservation,
    run: () => Promise<KrHostStatus | undefined>,
  ): AssistantMeasurementReceipt;
  read(attemptId: string): Promise<AssistantMeasurementReceipt | undefined>;
  runInOrder<T>(run: () => Promise<T>): Promise<T>;
  clear(): void;
}

const reconcile = (
  attempt: Attempt,
  status?: KrHostStatus,
): AssistantMeasurementReceipt => {
  const { proposalId, attemptId } = attempt.result;
  if (status?.attemptId !== attemptId)
    return { proposalId, attemptId, status: 'unknown' };
  if (status.state !== 'committed')
    return { proposalId, attemptId, status: status.state };
  const exact = ([status.fact, status.outcome] as const).every((ref, index) => {
    const reserved = index === 0 ? attempt.reservation.fact : attempt.reservation.outcome;
    return (
      ref.opId === reserved.opId &&
      ref.entityId === reserved.entityId &&
      Number.isSafeInteger(ref.seq) &&
      ref.seq > 0
    );
  });
  return exact
    ? {
        proposalId,
        attemptId,
        status: 'committed',
        ...(status.confirmation?.state === 'saved' ? { saved: true } : {}),
        local: {
          fact: status.fact,
          outcome: status.outcome,
        },
      }
    : { proposalId, attemptId, status: 'unknown' };
};

export const createKrAttemptQueue = (
  host: KrHostChannel,
  isLive: () => boolean,
  signal: AbortSignal,
): KrAttemptQueue => {
  const attempts = new Map<string, Attempt>();
  let execution = Promise.resolve();

  const check = (attempt: Attempt): Promise<void> =>
    (attempt.checking ??= (async () => {
      const status = await host.request({
        operation: 'status',
        attemptId: attempt.result.attemptId,
      });
      if (isLive())
        attempt.result = mergeMeasurementReceipt(
          attempt.result,
          reconcile(attempt, status),
        );
    })()
      .catch(() => undefined)
      .finally(() => {
        attempt.checking = undefined;
      }));

  const awaitOutcome = async (attempt: Attempt): Promise<void> => {
    const polling = new AbortController();
    const waiting = AbortSignal.any([signal, polling.signal]);
    const poll = async (): Promise<void> => {
      while (!waiting.aborted && isLive() && attempt.result.status === 'unknown') {
        await delay(CONFIRM_POLL_MS, undefined, { signal: waiting });
        if (isLive()) await check(attempt);
      }
    };
    try {
      // A late reply can still settle this attempt, but cannot hold the next
      // row past the confirmation window or start the old attempt again.
      await Promise.race([
        delay(CONFIRM_TIMEOUT_MS, undefined, { signal: waiting }),
        poll(),
      ]);
    } catch (error) {
      if (!waiting.aborted) throw error;
    } finally {
      polling.abort();
    }
  };

  const runInOrder = <T>(run: () => Promise<T>): Promise<T> => {
    const result = execution.then(run);
    execution = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  return {
    runInOrder,
    get: (attemptId: string): AssistantMeasurementReceipt | undefined =>
      attempts.get(attemptId)?.result,
    enqueue: (
      proposalId: string,
      attemptId: string,
      reservation: KrReservation,
      run: () => Promise<KrHostStatus | undefined>,
    ): AssistantMeasurementReceipt => {
      const attempt: Attempt = {
        result: { proposalId, attemptId, status: 'pending' },
        reservation,
      };
      attempts.set(attemptId, attempt);
      void runInOrder(async () => {
        const status = isLive()
          ? await run().catch(() => undefined)
          : { state: 'failed' as const, attemptId };
        attempt.result = reconcile(attempt, status);
        if (attempt.result.status === 'unknown') await awaitOutcome(attempt);
      });
      return attempt.result;
    },
    read: async (attemptId: string): Promise<AssistantMeasurementReceipt | undefined> => {
      const attempt = attempts.get(attemptId);
      if (!attempt || !isLive()) return undefined;
      if (attempt.result.status === 'unknown' || attempt.result.status === 'committed') {
        await check(attempt);
      }
      return isLive() ? attempt.result : undefined;
    },
    clear: (): void => {
      attempts.clear();
    },
  };
};
