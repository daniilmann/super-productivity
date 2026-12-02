import type {
  WeeklyDraftInspection,
  WeeklyDraftProbe,
  WeeklySaveApplication,
  WeeklySaveAttempt,
  WeeklySaveCandidate,
} from '@super-productivity/plugin-api';
import { readWeeklyBarrier } from '../../features/tasks/weekly-planning/weekly-shared-barrier';
import { LockAcquisitionTimeoutError } from '../../op-log/core/errors/sync-errors';
import { LOCK_NAMES } from '../../op-log/core/operation-log.const';
import type { LockService } from '../../op-log/sync/lock.service';

type UnknownReason = Extract<WeeklySaveApplication, { state: 'unknown' }>['reason'];
type ProofComparison = 'saved' | 'superseded' | 'unknown';

interface Application {
  candidate: WeeklySaveCandidate;
  attempt: WeeklySaveAttempt;
  isDocumentCurrent: () => boolean;
  documentSignal?: AbortSignal;
  locks: LockService;
  readComparison: (isLive: () => boolean) => Promise<() => ProofComparison>;
}

const APPLICATION_TIMEOUT_MS = 1000;

export const runWeeklySaveApplication = ({
  candidate,
  attempt,
  isDocumentCurrent,
  documentSignal,
  locks,
  readComparison,
}: Application): Promise<WeeklySaveApplication> => {
  const deadline = performance.now() + APPLICATION_TIMEOUT_MS;
  const controller = new AbortController();
  let resolve!: (result: WeeklySaveApplication) => void;
  const completion = new Promise<WeeklySaveApplication>((complete) => {
    resolve = complete;
  });
  const stopped = completion.then(() => undefined);
  const formSignal = attempt.signal;
  let finished = false;

  const finish = (result: WeeklySaveApplication): void => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    documentSignal?.removeEventListener('abort', revoke);
    formSignal.removeEventListener('abort', revoke);
    try {
      if (result.state === 'saved') attempt.applySaved(candidate);
    } catch {
      // The save was admitted before notifying the form.
    } finally {
      controller.abort();
      resolve(result);
    }
  };

  const fail = (reason: UnknownReason): void => {
    finish({
      state: 'unknown',
      reason: performance.now() >= deadline ? 'timeout' : reason,
    });
  };
  const revoke = (): void => {
    fail('inactive');
  };
  const timer = setTimeout(() => {
    fail('timeout');
  }, APPLICATION_TIMEOUT_MS);

  const isLive = (): boolean => {
    if (finished) return false;
    try {
      if (
        performance.now() < deadline &&
        !documentSignal?.aborted &&
        !formSignal.aborted &&
        isDocumentCurrent() &&
        attempt.isCurrent() &&
        !controller.signal.aborted &&
        performance.now() < deadline
      ) {
        return true;
      }
    } catch {
      // Treat a form that cannot report its currentness as inactive.
    }
    revoke();
    return false;
  };

  const inspectDraft = async (probe: WeeklyDraftProbe | null): Promise<void> => {
    const compare = await readComparison(isLive);
    if (!isLive()) return;
    const hasCurrentProof = (): boolean => {
      try {
        const proof = compare();
        if (performance.now() >= deadline) fail('timeout');
        else if (proof === 'superseded') finish({ state: 'superseded' });
        else if (proof === 'unknown') fail('proof');
        else return true;
      } catch {
        fail('proof');
      }
      return false;
    };

    const inspected = (draft: WeeklyDraftInspection): undefined => {
      if (!isLive()) return;
      if (draft.kind === 'different') {
        fail('draftChanged');
        return;
      }
      if (!hasCurrentProof()) return;
      try {
        if (draft.kind === 'matched' && !draft.enqueueDelete()) {
          fail('inactive');
          return;
        }
        finish({
          state: 'saved',
          draft: draft.kind === 'absent' ? 'absent' : 'deleteQueued',
        });
      } catch {
        fail('storage');
      }
    };
    if (probe === null) {
      inspected({ kind: 'absent' });
      return;
    }
    if (!hasCurrentProof()) return;
    try {
      probe(controller.signal, inspected, () => {
        if (isLive()) fail('storage');
      });
    } catch {
      if (isLive()) fail('storage');
    }
    await completion;
  };

  const run = async (): Promise<void> => {
    if (!isLive()) return;
    const hasBarrier = await Promise.race([readWeeklyBarrier(), stopped]);
    if (!hasBarrier || !isLive()) return;
    if (!hasBarrier()) {
      fail('barrierUnavailable');
      return;
    }

    let probe: WeeklyDraftProbe | null | undefined;
    try {
      probe = await Promise.race([attempt.prepare(controller.signal), stopped]);
    } catch {
      if (isLive()) fail('storage');
      return;
    }
    if (probe === undefined || !isLive()) return;
    const preparedProbe = probe;

    const request = async (
      name: string,
      callback: () => Promise<void>,
    ): Promise<void> => {
      if (!isLive()) return;
      if (!hasBarrier()) {
        fail('barrierUnavailable');
        return;
      }
      await locks.request(
        name,
        async () => {
          if (isLive()) await callback();
        },
        Math.ceil(deadline - performance.now()),
      );
    };
    const operation = request(LOCK_NAMES.OPERATION_LOG, async () => {
      const archive = { entered: false };
      const archiveLock = request(LOCK_NAMES.TASK_ARCHIVE, async () => {
        archive.entered = true;
        await Promise.race([inspectDraft(preparedProbe), completion]);
      });
      await Promise.race([archiveLock, completion]);
      // If the inner callback started, let it relinquish TASK_ARCHIVE first.
      if (archive.entered) await archiveLock;
    });
    await Promise.race([operation, completion]);
  };

  documentSignal?.addEventListener('abort', revoke, { once: true });
  formSignal.addEventListener('abort', revoke, { once: true });
  void run().catch((error: unknown) => {
    if (isLive())
      fail(error instanceof LockAcquisitionTimeoutError ? 'timeout' : 'proof');
  });
  return completion;
};
