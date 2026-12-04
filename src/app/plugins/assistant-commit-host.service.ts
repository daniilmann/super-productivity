import { inject, Injectable } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import { DataInitStateService } from '../core/data-init/data-init-state.service';
import { OpLog } from '../core/log';
import { bulkApplyOperations } from '../op-log/apply/bulk-hydration.action';
import { runWithBulkReplayFailureCollector } from '../op-log/apply/bulk-replay-failure-collector';
import { HydrationStateService } from '../op-log/apply/hydration-state.service';
import { LOCK_NAMES } from '../op-log/core/operation-log.const';
import type { AssistantEvidenceGuard } from '../op-log/persistence/assistant-journal';
import {
  AssistantAttemptPlan,
  AssistantAttemptRecovery,
  AssistantAttemptScope,
  AssistantAttemptStatus,
  AssistantCommitAdmission,
  AssistantCommittedOutcome,
  AssistantPluginOperation,
  AssistantPreparedPair,
} from '../op-log/persistence/assistant-journal.types';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { ImmediateUploadService } from '../op-log/sync/immediate-upload.service';
import { LockService } from '../op-log/sync/lock.service';
import { OperationWriteFlushService } from '../op-log/sync/operation-write-flush.service';
import { SuperSyncStatusService } from '../op-log/sync/super-sync-status.service';
import { MAX_PLUGIN_DATA_SIZE } from './plugin-persistence.model';
import { selectPluginUserDataFeatureState } from './store/plugin-user-data.reducer';
import { decodePersistedGzipBytes, SENTINEL } from './util/plugin-data-codec';

const OWNER: unique symbol = Symbol('AssistantCommitOwner');

export interface AssistantCommitOwner {
  readonly [OWNER]: string;
}

export interface AssistantJournalValues {
  readonly offered: string;
  readonly decision: string;
}

export interface AssistantFirstAdmission {
  readonly plan: AssistantAttemptPlan;
  /** Exact persisted strings of the previously verified and acknowledged links. */
  readonly values: AssistantJournalValues;
  readonly prepareEvidence?: () => Promise<AssistantEvidenceGuard | undefined>;
  /**
   * Confirm and consume the current one-shot C1 admission under OPERATION_LOG.
   * Requires independently established first issuance even if the journal is
   * empty. A repeated request or uncertain history must use status(attemptId).
   */
  readonly confirmFirst: (
    plan: AssistantAttemptPlan,
    values: AssistantJournalValues,
  ) => boolean;
}

export interface AssistantCommitRequest {
  readonly pair: AssistantPreparedPair;
  readonly prepareEvidence?: () => Promise<AssistantEvidenceGuard | undefined>;
  /**
   * Recheck the live binding, exact pair, link receipts, catch-up, wipe and
   * target against already gathered evidence. Runs synchronously before any
   * write is queued, under OPERATION_LOG. Invalidation of this evidence must
   * share that order. Return unknown when the evidence is incomplete.
   */
  readonly recheck: (
    plan: AssistantAttemptPlan,
    pair: AssistantPreparedPair,
    values: AssistantJournalValues,
  ) => AssistantCommitAdmission;
}

export type AssistantBeginResult =
  | AssistantAttemptStatus
  | {
      readonly state: 'begin';
      readonly attemptId: string;
      readonly owner: AssistantCommitOwner;
    };

export type AssistantFinishResult =
  | Exclude<AssistantAttemptStatus, AssistantCommittedOutcome>
  | (AssistantCommittedOutcome & { readonly replay?: 'applied' | 'pending' });

interface LiveAttempt {
  readonly owner: AssistantCommitOwner;
  readonly executorId: string;
  readonly values: AssistantJournalValues;
}

const valueFits = async ({ payload }: AssistantPluginOperation): Promise<boolean> => {
  const { data } = payload.actionPayload.pluginUserData;
  if (typeof data !== 'string') return false;
  const size = data.startsWith(SENTINEL)
    ? (await decodePersistedGzipBytes(data)).byteLength
    : new TextEncoder().encode(data).byteLength;
  return size <= MAX_PLUGIN_DATA_SIZE;
};

/** Internal receiver for Main's one-shot admission and prepared PLUGIN_USER_DATA pair. */
@Injectable({ providedIn: 'root' })
export class AssistantCommitHostService {
  private readonly _store = inject(Store);
  private readonly _opLog = inject(OperationLogStoreService);
  private readonly _lock = inject(LockService);
  private readonly _writes = inject(OperationWriteFlushService);
  private readonly _hydration = inject(HydrationStateService);
  private readonly _syncStatus = inject(SuperSyncStatusService);
  private readonly _upload = inject(ImmediateUploadService);
  private readonly _values = this._store.selectSignal(selectPluginUserDataFeatureState);
  private readonly _ready = toSignal(
    inject(DataInitStateService).isAllDataLoadedInitially$,
    {
      initialValue: false,
    },
  );
  private readonly _owners = new Map<string, LiveAttempt>();
  private readonly _claimedAdmissions = new WeakSet<AssistantFirstAdmission>();

  async begin(admission: AssistantFirstAdmission): Promise<AssistantBeginResult> {
    const plan = structuredClone(admission.plan);
    const values = { ...admission.values };
    const journal = await this._opLog.assistantJournal();
    return this._writes.flushThenRunExclusive(async () => {
      const evidence = await admission.prepareEvidence?.();
      const result = await journal.begin(
        plan,
        () => {
          if (
            !this._canCheckNow() ||
            (admission.prepareEvidence && !evidence) ||
            this._owners.has(plan.attemptId) ||
            this._claimedAdmissions.has(admission) ||
            !this._hasExactLinks(plan, values) ||
            !admission.confirmFirst(plan, values)
          ) {
            return false;
          }
          this._claimedAdmissions.add(admission);
          return true;
        },
        evidence,
      );
      if (result.state === 'existing') return result.status;
      const owner: AssistantCommitOwner = Object.freeze({ [OWNER]: plan.attemptId });
      this._owners.set(plan.attemptId, { owner, executorId: plan.executorId, values });
      return { state: 'begin', attemptId: plan.attemptId, owner };
    });
  }

  async commit(
    owner: AssistantCommitOwner,
    request: AssistantCommitRequest,
  ): Promise<AssistantFinishResult> {
    const attemptId = owner[OWNER];
    const pair = structuredClone(request.pair);
    const fits = await Promise.all([valueFits(pair.fact), valueFits(pair.outcome)]);
    const journal = await this._opLog.assistantJournal();
    const result = await this._writes.flushThenRunExclusive(async () => {
      const live = this._owners.get(attemptId);
      if (live?.owner !== owner) return journal.status(attemptId);
      this._owners.delete(attemptId);
      const evidence = await request.prepareEvidence?.();
      const written = await journal
        .commit(
          attemptId,
          live.executorId,
          pair,
          (plan) => {
            if (!this._canCheckNow()) return 'unknown';
            const values = this._values();
            if (
              (request.prepareEvidence && !evidence) ||
              !fits.every(Boolean) ||
              !this._hasExactLinks(plan, live.values) ||
              values.some(
                (value) =>
                  value.id === plan.fact.entityId || value.id === plan.outcome.entityId,
              )
            ) {
              return 'refused';
            }
            return request.recheck(plan, pair, live.values);
          },
          (committed) => {
            this._opLog.clearVectorClockCache();
            return this._apply(committed);
          },
          evidence,
        )
        .catch(async (error: unknown) => {
          if (!(error instanceof DOMException) || error.name !== 'AbortError')
            throw error;
          // This owner was consumed under OPERATION_LOG. After tx.done rejects,
          // the journal still has to find the current index and prove both IDs absent.
          const status = await journal.recordRefusal(
            attemptId,
            (plan) => plan.executorId === live.executorId,
          );
          return { status, replay: undefined };
        });
      if (!written.replay) return written.status;
      this._syncStatus.updatePendingOpsStatus(true);
      return { ...written.status, replay: written.replay };
    });
    if ('replay' in result && result.replay === 'applied') this._upload.trigger();
    return result;
  }

  /** Recover the original result by ID, including before or after a restart. */
  async status(
    attemptId: string,
    scope?: AssistantAttemptScope,
  ): Promise<AssistantAttemptStatus> {
    const journal = await this._opLog.assistantJournal();
    return this._lock.request(LOCK_NAMES.OPERATION_LOG, () =>
      journal.status(attemptId, scope),
    );
  }

  async recover(
    queries: readonly AssistantAttemptRecovery[],
    isCurrent: () => boolean,
  ): Promise<AssistantAttemptStatus[] | undefined> {
    const journal = await this._opLog.assistantJournal();
    return this._lock.request(LOCK_NAMES.OPERATION_LOG, async () => {
      if (!isCurrent()) return undefined;
      const results = await journal.recover(queries);
      // Linearize the list against Angular's projection while the durable cut
      // is still protected. Neither document IPC nor network runs in this lock.
      return isCurrent() ? results : undefined;
    });
  }

  /** Caller proves the old executor has stopped. Storage checks both reserved op IDs. */
  async recordRefusal(
    attemptId: string,
    confirmExecutorStopped: (plan: AssistantAttemptPlan) => boolean,
  ): Promise<AssistantAttemptStatus> {
    const journal = await this._opLog.assistantJournal();
    return this._lock.request(LOCK_NAMES.OPERATION_LOG, () =>
      journal.recordRefusal(attemptId, (plan) => {
        if (!confirmExecutorStopped(plan)) return false;
        this._owners.delete(attemptId);
        return true;
      }),
    );
  }

  private _canCheckNow(): boolean {
    return (
      this._ready() &&
      !this._hydration.isInSyncWindow() &&
      !this._writes.hasPendingWrites()
    );
  }

  private _hasExactLinks(
    plan: AssistantAttemptPlan,
    exact: AssistantJournalValues,
  ): boolean {
    const values = this._values();
    return (
      values.find((value) => value.id === plan.offered.entityId)?.data ===
        exact.offered &&
      values.find((value) => value.id === plan.decision.entityId)?.data === exact.decision
    );
  }

  private _apply(pair: AssistantPreparedPair): boolean {
    let failed = false;
    try {
      runWithBulkReplayFailureCollector(
        () => {
          failed = true;
        },
        () => {
          this._store.dispatch(
            bulkApplyOperations({
              operations: [pair.fact, pair.outcome],
              localClientId: pair.fact.clientId,
              atomicReplayGroups: [[pair.fact.id, pair.outcome.id]],
            }),
          );
        },
      );
    } catch {
      failed = true;
    }
    const applied = !failed && this._hasAppliedPair(pair);
    if (!applied) {
      OpLog.err('Assistant commit replay pending. Recover from the operation log.');
    }
    return applied;
  }

  private _hasAppliedPair({ fact, outcome }: AssistantPreparedPair): boolean {
    const values = this._values();
    return [fact, outcome].every(({ entityId, payload }) =>
      values.some(
        (value) =>
          value.id === entityId &&
          value.data === payload.actionPayload.pluginUserData.data,
      ),
    );
  }
}
