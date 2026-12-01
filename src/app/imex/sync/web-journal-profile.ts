import { InjectionToken } from '@angular/core';
import { BehaviorSubject, combineLatest, distinctUntilChanged, map } from 'rxjs';
import {
  admitJournalProfile,
  journalAdmissionRequest,
  AdmissionResult,
} from './journal-profile-admission';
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
  sameJournalCredential,
  type JournalProfileReview,
} from './journal-profile-review';
import {
  commitJournalSettings,
  pauseJournalSettings,
  pinCleanJournalEndpoint,
  prepareJournalResume,
  type JournalSettingsAttempt,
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
  private _writes = Promise.resolve();
  private readonly _localAppends = new JournalProfileAppends();
  private readonly _reviews = new JournalProfileReviews();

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
    return this._area?.resumePending === true && !this.isTransitioning;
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
    loadCredential: () => Promise<JournalCredential | null>,
    restore: (backup: JournalSettingsBackup) => Promise<void>,
  ): Promise<void> {
    if (
      !this._owner.value ||
      this._replacing ||
      (this._area?.replacement && !this._area.backup)
    )
      return;
    const id = ++this._attempt;
    this._beginTransition();
    let settled = false;
    try {
      if (this._localAppends.hasPending && !(await this._settleLocalAppends(id))) return;
      const area = await this._serialize(() => {
        const saved = this._area;
        if (!saved || !this._isCurrent(id)) return undefined;
        return prepareJournalResume(saved, restore, this._record, () =>
          this._isCurrent(id),
        );
      });
      if (!this._isCurrent(id)) return;
      settled = true;
      if (!area) return;
      const credential = await loadCredential();
      if (!credential || !this._isCurrent(id)) return;
      const result = await admitJournalProfile(
        journalAdmissionRequest(id, area, credential),
        {
          isCurrent: (attempt) => this._isCurrent(attempt),
          commitBinding: () =>
            this._serialize(async () => {
              this._assertCurrent(id);
              await this._record(area);
              this._assertCurrent(id);
            }),
        },
      );
      if (this._isCurrent(id)) this._admission.next(result);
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
    const id = ++this._attempt;
    const assertCurrent = (): void => {
      this._assertCurrent(id);
    };
    this._beginTransition();
    let settled = false;
    try {
      if (this._localAppends.hasPending && !(await this._settleLocalAppends(id)))
        return false;
      const area = await this._serialize(() => {
        const current = this._area;
        if (!current || !this._isCurrent(id)) return undefined;
        return pauseJournalSettings(current, attempt, this._record, assertCurrent);
      });
      if (!area || !this._isCurrent(id) || !(await attempt.drain())) return false;
      assertCurrent();

      const saveOrdinary = (): Promise<void> =>
        this._serialize(async () => {
          assertCurrent();
          await attempt.savePublicAndOrdinary(assertCurrent);
        });
      if (!attempt.credential) {
        await saveOrdinary();
        settled = true;
        return this._isCurrent(id);
      }

      const credential = await attempt.credential();
      assertCurrent();
      if (review && !sameJournalCredential(review, credential)) return false;
      const transition = { started: false };
      const pinned =
        credential &&
        (review
          ? { ...area, endpoint: review.endpoint }
          : await this._serialize(() => {
              assertCurrent();
              return pinCleanJournalEndpoint(area, credential.endpoint, this._record);
            }));
      const result = pinned
        ? await admitJournalProfile(
            journalAdmissionRequest(id, pinned, credential, !!review),
            {
              isCurrent: (candidateId) => this._isCurrent(candidateId),
              commitBinding: (binding) =>
                this._serialize(async () => {
                  assertCurrent();
                  transition.started = true;
                  await commitJournalSettings(
                    review ? area : pinned,
                    binding,
                    credential,
                    attempt,
                    {
                      assertCurrent,
                      record: this._record,
                      recover: (pending) => {
                        // Re-arm recovery even if the final write reached storage.
                        this._area = pending;
                        return restoreJournalSettings(
                          pending,
                          attempt.restore,
                          this._record,
                        );
                      },
                    },
                  );
                }),
            },
          )
        : CLOSED;
      assertCurrent();
      if (result.status !== 'ready' && !transition.started) {
        if (!review) await saveOrdinary();
        settled = true;
        return false;
      }
      this._admission.next(result);
      settled = result.status === 'ready';
      return settled;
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
    } finally {
      if (this._isCurrent(id)) this._replacing = false;
      this._finishTransition(id, settled);
    }
  }

  private _beginTransition(): void {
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
