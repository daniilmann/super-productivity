import { inject, Injectable } from '@angular/core';
import { Store } from '@ngrx/store';
import { deepEqual } from '@sp/sync-core';
import type {
  AcceptedRef,
  WeeklySaveApplication,
  WeeklySaveAttempt,
  WeeklySaveCandidate,
  WeeklyTaskSaveState as SaveState,
} from '@super-productivity/plugin-api';
import { combineLatest, firstValueFrom } from 'rxjs';
import { ArchiveDbAdapter } from '../../core/persistence/archive-db-adapter.service';
import { ClientIdService } from '../../core/util/client-id.service';
import {
  readRestoreArchives,
  type RestoreArchives,
} from '../../features/archive/weekly-restore-archive';
import { selectProjectFeatureState } from '../../features/project/store/project.selectors';
import { selectSectionFeatureState } from '../../features/section/store/section.selectors';
import { selectTaskFeatureState } from '../../features/tasks/store/task.selectors';
import type { Task, TaskState } from '../../features/tasks/task.model';
import { classifyCutoff } from '../../features/tasks/weekly-planning/week-calendar';
import {
  assertWeeklyActiveOperation,
  isReceiptedWeeklyOutcome,
  type ReceiptedWeeklyOutcome,
} from '../../features/tasks/weekly-planning/weekly-active-outcome';
import { reasonTaskSources } from '../../features/tasks/weekly-planning/prepare-weekly-return-reason';
import { type WeeklyReturnReasonOutcome } from '../../features/tasks/weekly-planning/weekly-return-reason-outcome';
import { ServerClock } from './server-clock';
import { readWeeklyCommandReceipt } from '../../features/tasks/weekly-planning/weekly-command-receipt';
import { assertWeeklyRestoreOperation } from '../../features/tasks/weekly-planning/weekly-restore-outcome';
import { matchesRestorePlacement } from '../../features/tasks/weekly-planning/weekly-restore-placement';
import {
  matchesRestoreProjection,
  type RestorePlan,
} from '../../features/tasks/weekly-planning/weekly-restore-plan';
import { readWeeklyBarrier } from '../../features/tasks/weekly-planning/weekly-shared-barrier';
import {
  isKnownWeeklyPlanning,
  lastReturnFact,
  type WeeklyTime,
} from '../../features/tasks/weekly-planning/weekly-task-state';
import { SyncWrapperService } from '../../imex/sync/sync-wrapper.service';
import { LOCK_NAMES } from '../../op-log/core/operation-log.const';
import {
  extractActionPayload,
  type OperationLogEntry,
} from '../../op-log/core/operation.types';
import { OperationLogStoreService } from '../../op-log/persistence/operation-log-store.service';
import {
  fingerprintWeeklyActiveOutcome,
  fingerprintWeeklyRestoreOperation,
  type WeeklyExactUpload,
} from '../../op-log/persistence/weekly-exact-upload';
import { WeeklyOpsFreshness } from '../../op-log/persistence/weekly-ops-freshness.service';
import { LockService } from '../../op-log/sync/lock.service';
import { IS_ONLINE$ } from '../../util/is-online.token';
import { WEEKLY_TASK_PLUGIN_ID } from '../weekly-task-message';
import { runWeeklySaveApplication } from './weekly-save-application';

export type WeeklyTaskSaveStateResult = SaveState;

type Ref = AcceptedRef['ref'];
type Result =
  | Omit<Extract<SaveState, { state: 'saved' }>, 'sync'>
  | Omit<Exclude<SaveState, { state: 'saved' }>, 'sync'>;
type ReturnComparison = 'current' | 'superseded' | 'unknown';
type RestoreResult = {
  kind: 'restore';
  requestId: string;
  matches?: (active: TaskState) => boolean;
};
type Evidence = {
  basis: WeeklyOpsFreshness['installedBasis'];
  clientId: string;
  lastSeq: number;
  prunedThrough: number | null;
  entry: OperationLogEntry;
  outcome: ReceiptedWeeklyOutcome | RestoreResult;
  archives: RestoreArchives;
  proof?: WeeklyExactUpload;
};

export interface WeeklySaveEvidence {
  readonly basis: Evidence['basis'];
  readonly requestId: string;
  readonly opId: string;
  readonly clientId: string;
  readonly resultId: string;
  readonly outcomeSha256: string;
}

export type PublishWeeklySaveState = (
  result: SaveState,
  proof?: WeeklySaveEvidence,
) => void;

interface SavePublication {
  readonly evidence: WeeklySaveEvidence;
  readonly signal: AbortSignal;
}

const publicationEvidence = (
  ref: Ref,
  evidence?: Evidence,
): WeeklySaveEvidence | undefined =>
  evidence?.proof && {
    basis: evidence.basis,
    requestId: evidence.outcome.requestId,
    opId: evidence.proof.opId,
    clientId: evidence.proof.clientId,
    resultId: ref.resultId,
    outcomeSha256: evidence.proof.outcomeSha256,
  };

const compareReturn = (
  task: Task,
  assignmentId: string,
  interval: WeeklyTime['interval'],
): ReturnComparison => {
  const before = lastReturnFact(task, 'before')?.assignmentId === assignmentId;
  const elapsed = lastReturnFact(task, 'atOrAfter');
  const after = elapsed?.assignmentId === assignmentId;
  if (before === after) return before ? 'current' : 'superseded';

  // When the cutoff changes the answer, only server time can settle it.
  const side = interval && elapsed && classifyCutoff(interval, elapsed.endUtc);
  if (!side || side === 'uncertain') return 'unknown';
  return (side === 'before' ? before : after) ? 'current' : 'superseded';
};

@Injectable({ providedIn: 'root' })
export class WeeklyTaskSaveState {
  private readonly _client = inject(ClientIdService);
  private readonly _log = inject(OperationLogStoreService);
  private readonly _freshness = inject(WeeklyOpsFreshness);
  private readonly _store = inject(Store);
  private readonly _active = this._store.selectSignal(selectTaskFeatureState);
  private readonly _projects = this._store.selectSignal(selectProjectFeatureState);
  private readonly _sections = this._store.selectSignal(selectSectionFeatureState);
  private readonly _archive = inject(ArchiveDbAdapter);
  private readonly _locks = inject(LockService);
  private readonly _syncState = inject(SyncWrapperService).syncState$;
  private readonly _online = inject(IS_ONLINE$);
  private readonly _clock = inject(ServerClock);

  async read(
    ref: Ref,
    isCurrent: () => boolean,
    respond?: PublishWeeklySaveState,
  ): Promise<SaveState> {
    const [online, status] = await firstValueFrom(
      combineLatest([this._online, this._syncState]),
    );
    const sync = !online ? 'offline' : status === 'ERROR' ? 'error' : 'ok';
    const unknown: SaveState = { state: 'unknown', sync };
    let published = false;
    const publish = (result: SaveState, proof?: WeeklySaveEvidence): SaveState => {
      if (published || !isCurrent()) return unknown;
      published = true;
      respond?.(result, proof);
      return result;
    };
    try {
      const hasBarrier = await readWeeklyBarrier();
      if (!isCurrent() || !hasBarrier()) return publish(unknown);
      return await this._locks.request(LOCK_NAMES.OPERATION_LOG, async () => {
        if (!isCurrent() || !hasBarrier()) return publish(unknown);
        return this._locks.request(LOCK_NAMES.TASK_ARCHIVE, async () => {
          if (!isCurrent() || !hasBarrier()) return publish(unknown);
          const evidence = await this._readEvidence(ref, isCurrent);
          const result = this._result(ref, evidence);
          return publish(
            { ...result, sync },
            result.state === 'saved' ? publicationEvidence(ref, evidence) : undefined,
          );
        });
      });
    } catch {
      return publish(unknown);
    }
  }

  apply(
    ref: Ref,
    candidate: WeeklySaveCandidate,
    attempt: WeeklySaveAttempt,
    isCurrent: () => boolean,
    publication?: SavePublication,
  ): Promise<WeeklySaveApplication> {
    const basis = this._freshness.installedBasis;
    return runWeeklySaveApplication({
      candidate,
      attempt,
      isDocumentCurrent: isCurrent,
      documentSignal: publication?.signal,
      locks: this._locks,
      readComparison: async (isLive) => {
        const evidence = await this._readEvidence(ref, isLive);
        const proof = publicationEvidence(ref, evidence);
        const published = publication?.evidence;
        const isExact =
          proof &&
          evidence?.basis === basis &&
          (!published || (published.basis === basis && deepEqual(published, proof)));
        return () => {
          if (!isExact) return 'unknown';
          const current = this._result(ref, evidence);
          if (current.state === 'superseded') return 'superseded';
          return current.state === 'saved' &&
            current.resultId === candidate.resultId &&
            current.savedAt === candidate.savedAt
            ? 'saved'
            : 'unknown';
        };
      },
    });
  }

  private async _readEvidence(
    ref: Ref,
    isCurrent: () => boolean,
  ): Promise<Evidence | undefined> {
    const basis = this._freshness.installedBasis;
    const clientId = await this._client.loadCommittedClientId();
    if (!isCurrent() || !clientId) return undefined;
    const [entry, lastSeq, prunedThrough, rawRebuild] = await Promise.all([
      this._log.getOpById(ref.opId),
      this._log.getLastSeq(),
      this._log.getPrunedThrough(),
      this._log.isRawRebuildIncomplete(),
    ]);
    if (
      !isCurrent() ||
      !entry ||
      rawRebuild ||
      entry.source !== 'local' ||
      entry.op.id !== ref.opId ||
      entry.op.clientId !== clientId ||
      entry.seq > lastSeq ||
      prunedThrough === null ||
      !this._freshness.isCurrentAt(basis, clientId, lastSeq, prunedThrough)
    )
      return undefined;

    const accepted = await this._readAccepted(entry, ref, isCurrent);
    return accepted && { ...accepted, basis, clientId, entry, lastSeq, prunedThrough };
  }

  private async _readAccepted(
    entry: OperationLogEntry,
    ref: Ref,
    isCurrent: () => boolean,
  ): Promise<Pick<Evidence, 'outcome' | 'archives' | 'proof'> | undefined> {
    const payload = extractActionPayload(entry.op.payload);
    const receipt = readWeeklyCommandReceipt(payload['weeklyCommandReceipt']);
    if (receipt?.pluginId !== WEEKLY_TASK_PLUGIN_ID || receipt.resultId !== ref.resultId)
      return undefined;
    const active = assertWeeklyActiveOperation(entry.op.actionType, payload, entry.op);
    const restore = assertWeeklyRestoreOperation(entry.op.actionType, payload, entry.op);
    const outcome = isReceiptedWeeklyOutcome(active) ? active : undefined;
    if (!outcome && !restore?.requestId) return undefined;
    const [archives, proof] = await Promise.all([
      readRestoreArchives(this._archive),
      this._log.readWeeklyExactUpload(ref.opId),
    ]);
    if (!isCurrent()) return undefined;
    const exact =
      proof?.opId === ref.opId &&
      proof.seq === entry.seq &&
      proof.clientId === entry.op.clientId &&
      Number.isSafeInteger(proof.confirmedAt) &&
      proof.outcomeSha256 ===
        (await (outcome
          ? fingerprintWeeklyActiveOutcome(outcome, receipt)
          : fingerprintWeeklyRestoreOperation(entry.op)));
    const accepted =
      outcome ?? (restore && (await this._readRestoreResult(entry, restore, archives)));
    if (!accepted || !isCurrent()) return undefined;
    return {
      outcome: accepted,
      archives,
      ...(exact && { proof }),
    };
  }

  private async _readRestoreResult(
    entry: OperationLogEntry,
    restore: RestorePlan,
    archives: RestoreArchives,
  ): Promise<RestoreResult | undefined> {
    if (!restore.requestId) return undefined;
    const result: RestoreResult = { kind: 'restore', requestId: restore.requestId };
    if (
      entry.applicationStatus !== 'applied' ||
      entry.rejectedAt !== undefined ||
      entry.reducerRejectedAt !== undefined
    )
      return result;
    const checkpoint = await this._archive.readLocalRestoreCheckpoint(entry);
    if (checkpoint.completed.young && checkpoint.completed.old) {
      result.matches = (active) =>
        matchesRestoreProjection(
          restore,
          checkpoint.application,
          active,
          archives.young,
          archives.old,
        ) &&
        matchesRestorePlacement(
          restore,
          checkpoint.application,
          this._projects(),
          this._sections(),
        );
    }
    return result;
  }

  private _result(ref: Ref, evidence?: Evidence): Result {
    if (
      !evidence ||
      !this._freshness.isCurrentAt(
        evidence.basis,
        evidence.clientId,
        evidence.lastSeq,
        evidence.prunedThrough,
      )
    ) {
      return { state: 'unknown' };
    }
    const { entry, outcome, archives, proof } = evidence;
    if (entry.rejectedAt !== undefined || entry.reducerRejectedAt !== undefined)
      return { state: 'failed' };
    const active = this._active();
    // A replayed reason can be checked as soon as the installed basis is
    // proven, even during startup before the task feature marks data loaded.
    if (outcome.kind === 'setReturnReason') {
      if (entry.applicationStatus !== 'applied') return { state: 'unknown' };
      const state = this._compareReturnReason(outcome, active, archives);
      return state === 'current' ? this._confirmed(ref, entry, proof) : { state };
    }
    const { entities, isDataLoaded } = active;
    if (!isDataLoaded) return { state: 'unknown' };
    if (outcome.kind === 'restore') {
      if (!outcome.matches) return { state: 'unknown' };
      if (!outcome.matches(active)) return { state: 'superseded' };
      return this._confirmed(ref, entry, proof);
    }
    const { taskId } = outcome;
    const archived =
      Object.hasOwn(archives.young.entities, taskId) ||
      Object.hasOwn(archives.old.entities, taskId);
    const task = Object.hasOwn(entities, taskId) ? entities[taskId] : undefined;
    if (!task || archived) return { state: 'superseded' };
    if (task.weeklyPlanning && !isKnownWeeklyPlanning(task.weeklyPlanning))
      return { state: 'unknown' };
    const { kind, fields } = outcome;
    const matches =
      kind === 'setPriority'
        ? task.priority === fields.priority &&
          deepEqual(task.weeklyFieldOrigins?.priority, fields.weeklyFieldOrigins.priority)
        : task.isDone === fields.isDone &&
          (task.doneOn ?? null) === fields.doneOn &&
          (task.wontDoOn ?? null) === fields.wontDoOn &&
          deepEqual(task.weeklyPlanning, fields.weeklyPlanning);
    if (!matches) return { state: 'superseded' };

    return this._confirmed(ref, entry, proof);
  }

  private _compareReturnReason(
    { taskId, assignmentId, fields }: WeeklyReturnReasonOutcome,
    active: TaskState,
    archives: RestoreArchives,
  ): ReturnComparison {
    const { task, location, archive } = reasonTaskSources(active, archives, taskId);
    if (!task) return 'superseded';
    const interval = this._clock.nowInterval();
    const sources = location === 'active' ? [task] : archive;
    let comparison: 'current' | 'unknown' = 'current';
    for (const copy of sources) {
      if (
        !deepEqual(
          copy.weeklyReturnNotes?.[assignmentId],
          fields.weeklyReturnNotes[assignmentId],
        )
      )
        return 'superseded';
      const match = compareReturn(copy, assignmentId, interval);
      if (match === 'superseded') return match;
      if (match === 'unknown') comparison = match;
    }
    return comparison;
  }

  private _confirmed(
    ref: Ref,
    entry: OperationLogEntry,
    proof?: WeeklyExactUpload,
  ): Result {
    if (proof)
      return { state: 'saved', resultId: ref.resultId, savedAt: proof.confirmedAt };
    return { state: entry.syncedAt === undefined ? 'pending' : 'unknown' };
  }
}
