import { InjectionToken } from '@angular/core';
import { StartupRestoreNotEmptyError } from '../../op-log/backup/empty-startup-journal';
import {
  BehaviorSubject,
  combineLatest,
  distinctUntilChanged,
  filter,
  firstValueFrom,
  map,
  of,
  switchMap,
  take,
} from 'rxjs';
import type { AdmissionResult } from './journal-profile-admission';
import {
  JournalArea,
  type JournalSettingsBackup,
  openJournalAreaStore,
  restoreJournalSettings,
  takeJournalAreaOwnership,
  writeJournalArea,
} from './web-journal-profile-store';

import { JournalProfileAppends } from './journal-profile-appends';
import {
  canReviewJournalArea,
  JournalProfileReviews,
  type JournalProfileReview,
} from './journal-profile-review';
import type {
  JournalSettingsAttempt,
  LoadJournalCredential,
} from './journal-profile-settings';
export type { JournalProfileReview } from './journal-profile-review';
const CLOSED = { status: 'closed' } as const;

export interface JournalCredential {
  endpoint: string;
  bearerToken: string;
}

export class WebJournalProfile {
  private readonly _owner = new BehaviorSubject(false);
  readonly ownership$ = this._owner.pipe(distinctUntilChanged());
  private readonly _admission = new BehaviorSubject<AdmissionResult>(CLOSED);
  private readonly _transitioning = new BehaviorSubject(false);
  readonly exchangePolicyChanges$ = combineLatest([
    this._owner,
    this._admission,
    this._transitioning,
  ]);
  readonly exchangeAllowed$ = this.exchangePolicyChanges$.pipe(
    map(() => this.canExchange),
    distinctUntilChanged(),
  );

  private _area?: JournalArea;
  private _db?: Awaited<ReturnType<typeof openJournalAreaStore>>;
  private _attempt = 0;
  private _replacing = false;
  private _pausedGeneration?: string;
  private _settlingDraftGeneration?: string;
  private _retryUnchangedSave?: LoadJournalCredential;
  private _writes = Promise.resolve();
  private readonly _localAppends = new JournalProfileAppends();
  private readonly _reviews = new JournalProfileReviews();

  afterCurrentTransition<T>(
    run: (stillCurrent: () => boolean) => Promise<T>,
  ): Promise<T | undefined> {
    const id = this._attempt;
    return firstValueFrom(
      this.exchangePolicyChanges$.pipe(
        filter(() => !this._isCurrent(id) || !this.isTransitioning),
        take(1),
        switchMap(() =>
          this._isCurrent(id)
            ? run(() => this._isCurrent(id) && !this.isTransitioning)
            : of(undefined),
        ),
      ),
    );
  }

  // Capture this inside the replacement operation, after it acquires its own attempt.
  captureReplacementAttempt(): () => boolean {
    const id = this._attempt;
    return () => this._isCurrent(id);
  }

  get exchangeEpoch(): number {
    const attemptEpoch = this._attempt * 2;
    return attemptEpoch + Number(!this.isTransitioning);
  }

  get isTransitioning(): boolean {
    return this._transitioning.value;
  }

  get isReplacingState(): boolean {
    return this._replacing;
  }

  get canResumeAfterNetworkReturn(): boolean {
    return (
      !this.isTransitioning &&
      (this._area?.resumePending === true || !!this._retryUnchangedSave)
    );
  }

  get canExchange(): boolean {
    return (
      this._owner.value &&
      !this._transitioning.value &&
      this._admission.value.status === 'ready'
    );
  }

  get captureGeneration(): string | undefined {
    const admission = this._admission.value;
    return this.canExchange &&
      admission.status === 'ready' &&
      !this._area?.awaitingReviewSync
      ? admission.generation
      : undefined;
  }

  get pausedDraftGeneration(): string | undefined {
    const area = this._area;
    const proven = area && !area.backup && (area.clean || area.subject !== null);
    return this._owner.value && !this._transitioning.value && proven
      ? this._pausedGeneration
      : undefined;
  }

  get settlingDraftGeneration(): string | undefined {
    // Only the outcomes of existing draft transactions cross the pause.
    return this._settlingDraftGeneration;
  }

  reserveLocalAppend(
    generation: string,
    settled: Promise<boolean>,
    reconcile: (stillOldArea: () => boolean) => Promise<boolean>,
  ): boolean {
    const areaId = this._area?.id;
    const currentGeneration = this.captureGeneration ?? this.pausedDraftGeneration;
    if (!areaId || !generation || generation !== currentGeneration) return false;
    this._localAppends.reserve(areaId, settled, reconcile);
    return true;
  }

  private async _settleLocalAppends(attemptId: number): Promise<boolean> {
    const settled = await this._localAppends.settle(
      (areaId) =>
        this._isCurrent(attemptId) && this.isTransitioning && this._area?.id === areaId,
    );
    return settled && this._isCurrent(attemptId);
  }

  get hasBoundSubject(): boolean {
    return this._area?.subject != null;
  }

  get canReview(): boolean {
    return (
      this._owner.value &&
      !this.isTransitioning &&
      !!this._area &&
      canReviewJournalArea(this._area)
    );
  }

  offerReview(credential: JournalCredential): JournalProfileReview | undefined {
    return this.canReview && this._area
      ? this._reviews.offer(this._area, this._attempt, credential)
      : undefined;
  }

  async finishReviewSync(epoch: number): Promise<void> {
    if (this.exchangeEpoch !== epoch || !this.canExchange) return;
    if (!this._area?.awaitingReviewSync) return;
    const id = this._attempt;
    await this._serialize(async () => {
      const area = this._area;
      if (!this._isCurrent(id) || !area?.awaitingReviewSync) return;
      await this._record({ ...area, awaitingReviewSync: undefined });
      if (this._isCurrent(id)) this._admission.next(this._admission.value);
    });
  }

  canExchangeWith(isSuperSync: boolean): boolean {
    return isSuperSync
      ? this.canExchange
      : this._owner.value &&
          !this.hasBoundSubject &&
          !this._transitioning.value &&
          !this._area?.backup &&
          !this._area?.replacement;
  }

  assertConfigProjected(isReservedCycle: boolean): void {
    if (
      !this._owner.value ||
      this._area?.backup ||
      (this.isTransitioning && !this._replacing && !isReservedCycle)
    ) {
      throw new Error('Sync settings transition is not settled');
    }
  }

  start(): Promise<void> {
    return takeJournalAreaOwnership((db, area) => {
      this._db = db;
      this._area = area;
      this._pausedGeneration = crypto.randomUUID();
      this._owner.next(true);
    });
  }

  async resume(
    loadCredential: LoadJournalCredential,
    restore: (backup: JournalSettingsBackup) => Promise<void>,
    networkReturned = false,
  ): Promise<void> {
    const saved = this._area;
    const retrySave = networkReturned ? this._retryUnchangedSave : undefined;
    if (
      !this._owner.value ||
      !saved ||
      this._replacing ||
      (saved.replacement && !saved.backup)
    )
      return;
    // Startup can arrive after an editor already acquired a usable local binding.
    if (
      saved.phase === 'paused' &&
      !saved.resumePending &&
      this.pausedDraftGeneration &&
      !retrySave
    )
      return;
    const id = ++this._attempt;
    this._beginTransition();
    this._retryUnchangedSave = retrySave;
    let settled = false;
    try {
      if (this._localAppends.hasPending && !(await this._settleLocalAppends(id))) return;
      this._retryUnchangedSave = undefined;
      // The profile token is also used by the initial app bundle.
      const { resumeJournalSettings } = await import('./journal-profile-settings');
      const result = await resumeJournalSettings(id, loadCredential, restore, retrySave, {
        currentArea: () => this._area,
        isCurrent: (attempt) => this._isCurrent(attempt),
        onNetworkFailure: () => {
          this._retryUnchangedSave = retrySave;
        },
        record: this._record,
        serialize: (write) => this._serialize(write),
      });
      settled = this._isCurrent(id);
      if (settled && result) this._admission.next(result);
    } catch {
      settled = false;
      if (this._isCurrent(id)) this._admission.next(CLOSED);
    } finally {
      this._finishTransition(id, settled);
    }
  }

  async save(attempt: JournalSettingsAttempt): Promise<boolean> {
    const reason = this._area?.replacement;
    const review =
      attempt.review && this._reviews.take(attempt.review, this._area, this._attempt);
    if (attempt.review && (!review || !attempt.credential || !this.canReview))
      return false;
    if (
      !this._owner.value ||
      this._replacing ||
      (reason && !review && !(reason === 'rotation' && attempt.credential))
    ) {
      return false;
    }
    const canRetry = this.canExchange && this._area?.phase === 'active' && !review;
    const id = ++this._attempt;
    const assertCurrent = (): void => {
      this._assertCurrent(id);
    };
    this._beginTransition();
    let settled = false;
    try {
      if (this._localAppends.hasPending && !(await this._settleLocalAppends(id)))
        return false;
      const { pauseJournalSettings, saveJournalSettings } =
        await import('./journal-profile-settings');
      const area = await this._serialize(() => {
        const current = this._area;
        if (!current || !this._isCurrent(id)) return undefined;
        return pauseJournalSettings(current, attempt, this._record, assertCurrent);
      });
      if (!area || !this._isCurrent(id) || !(await attempt.drain())) return false;
      assertCurrent();

      const result = await saveJournalSettings(id, area, attempt, review, canRetry, {
        assertCurrent,
        isCurrent: (candidateId) => this._isCurrent(candidateId),
        serialize: (write) => this._serialize(write),
        record: this._record,
        recover: (pending) => {
          // Re-arm recovery even if the final write reached storage.
          this._area = pending;
          return restoreJournalSettings(pending, attempt.restore, this._record);
        },
      });
      assertCurrent();
      this._retryUnchangedSave = result.retry;
      if (result.admission) this._admission.next(result.admission);
      settled = result.settled;
      return result.saved;
    } catch {
      return false;
    } finally {
      this._finishTransition(id, settled);
    }
  }

  async replaceState<T>(
    reason: NonNullable<JournalArea['replacement']>,
    operation: () => Promise<T>,
    runWithSyncBlocked: (run: () => Promise<T>) => Promise<T>,
    restoreAdmission: boolean,
  ): Promise<T> {
    const area = this._area;
    if (!this._owner.value || !area || (this.isTransitioning && reason !== 'reset')) {
      throw new Error('Journal profile transition is unavailable');
    }
    const admission = this._admission.value;
    const id = ++this._attempt;
    this._replacing = true;
    this._beginTransition();
    let settled = false;
    try {
      return await runWithSyncBlocked(async () => {
        await this._serialize(async () => {
          this._assertCurrent(id);
          await this._record({
            ...area,
            phase: 'paused',
            resumePending: undefined,
            replacement: reason,
            replacementReady: undefined,
          });
        });
        if (!(await this._settleLocalAppends(id))) {
          throw new Error('Journal profile writes did not settle');
        }
        this._assertCurrent(id);
        const result = await operation();
        this._assertCurrent(id);
        if (restoreAdmission && !area.replacement) {
          await this._serialize(() => this._record(area));
          if (admission.status === 'ready') {
            this._admission.next({ ...admission, generation: crypto.randomUUID() });
          }
        } else if (reason === 'import' || (reason === 'restore' && !restoreAdmission)) {
          await this._serialize(async () => {
            this._assertCurrent(id);
            if (this._area) await this._record({ ...this._area, replacementReady: true });
          });
        }
        settled = true;
        return result;
      });
    } catch (error) {
      if (reason === 'restore' && error instanceof StartupRestoreNotEmptyError) {
        await this._serialize(async () => {
          if (!this._isCurrent(id)) return;
          await this._record(area);
          if (this._isCurrent(id)) {
            this._admission.next(
              admission.status === 'ready'
                ? { ...admission, generation: crypto.randomUUID() }
                : admission,
            );
            settled = true;
          }
        });
      }
      throw error;
    } finally {
      if (this._isCurrent(id)) this._replacing = false;
      this._finishTransition(id, settled);
    }
  }

  private _beginTransition(): void {
    this._retryUnchangedSave = undefined;
    if (!this._transitioning.value) {
      this._settlingDraftGeneration =
        this.captureGeneration ?? this.pausedDraftGeneration;
    }
    this._transitioning.next(true);
    this._admission.next(CLOSED);
  }

  private _finishTransition(id: number, settled: boolean): void {
    if (!this._isCurrent(id)) return;
    this._pausedGeneration = settled ? crypto.randomUUID() : undefined;
    this._settlingDraftGeneration = undefined;
    this._transitioning.next(false);
  }

  private _isCurrent(id: number): boolean {
    return this._owner.value && id === this._attempt;
  }

  private _assertCurrent(id: number): void {
    if (!this._isCurrent(id)) throw new Error('Journal profile attempt was replaced');
  }

  private _record = async (area: JournalArea): Promise<void> => {
    if (!this._db) throw new Error('Journal profile storage is unavailable');
    await writeJournalArea(this._db, area);
    this._area = area;
  };

  private _serialize<T>(write: () => T | Promise<T>): Promise<T> {
    const result = this._writes.then(write);
    this._writes = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export const WEB_JOURNAL_PROFILE = new InjectionToken<WebJournalProfile>(
  'web journal profile',
);
