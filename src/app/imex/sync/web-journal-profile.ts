import { InjectionToken } from '@angular/core';
import { BehaviorSubject, combineLatest, distinctUntilChanged, map } from 'rxjs';
import {
  admitJournalProfile,
  AdmissionRequest,
  AdmissionResult,
} from './journal-profile-admission';
import {
  inspectNewJournalArea,
  JournalArea,
  JournalSettingsBackup,
  openJournalAreaStore,
  readJournalArea,
  writeJournalArea,
} from './web-journal-profile-store';

const AREA_LOCK = 'sup-journal-profile-owner';
const CLOSED = { status: 'closed' } as const;

export interface JournalCredential {
  endpoint: string;
  bearerToken: string;
}

interface StagedJournalSettings {
  install(): Promise<void>;
  publish(): void;
}

interface SaveAttempt {
  credential?: () => Promise<JournalCredential | null>;
  drain: () => Promise<boolean>;
  prepare: () => Promise<JournalSettingsBackup>;
  stage: (
    credential: JournalCredential,
    assertCurrent: () => void,
  ) => Promise<StagedJournalSettings>;
  savePublicAndOrdinary: (assertCurrent: () => void) => Promise<void>;
  restore: (backup: JournalSettingsBackup) => Promise<void>;
}

interface LocalAppendReservation {
  areaId: string;
  settled: Promise<boolean>;
  reconcile: (stillOldArea: () => boolean) => Promise<boolean>;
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
  private _pausedGeneration?: string;
  private _settlingDraftGeneration?: string;
  private _writes = Promise.resolve();
  private readonly _localAppends = new Set<LocalAppendReservation>();

  get canExchange(): boolean {
    return (
      this._owner.value &&
      !this._transitioning.value &&
      this._admission.value.status === 'ready'
    );
  }

  get captureGeneration(): string | undefined {
    const admission = this._admission.value;
    return this.canExchange && admission.status === 'ready'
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
    reconcile: LocalAppendReservation['reconcile'],
  ): boolean {
    const areaId = this._area?.id;
    const currentGeneration = this.captureGeneration ?? this.pausedDraftGeneration;
    if (!areaId || !generation || generation !== currentGeneration) return false;
    const reservation = { areaId, settled: settled.catch(() => false), reconcile };
    this._localAppends.add(reservation);
    void reservation.settled.then((proven) => {
      if (proven) this._localAppends.delete(reservation);
    });
    return true;
  }

  private async _settleLocalAppends(attemptId: number): Promise<boolean> {
    const reservations = [...this._localAppends];
    // Wait outside OPERATION_LOG so append effects can take it to finish.
    await Promise.all(reservations.map(({ settled }) => settled));
    for (const reservation of reservations) {
      if (!this._localAppends.has(reservation)) continue;
      const stillOldArea = (): boolean =>
        this._isCurrent(attemptId) &&
        this._transitioning.value &&
        this._area?.id === reservation.areaId;
      if (!stillOldArea()) return false;
      const proven = await reservation.reconcile(stillOldArea);
      if (!stillOldArea()) return false;
      if (proven) this._localAppends.delete(reservation);
    }
    return this._isCurrent(attemptId) && this._localAppends.size === 0;
  }

  get hasBoundSubject(): boolean {
    return this._area?.subject != null;
  }

  canExchangeWith(isSuperSync: boolean): boolean {
    return isSuperSync
      ? this.canExchange
      : this._owner.value &&
          !this.hasBoundSubject &&
          !this._transitioning.value &&
          !this._area?.backup;
  }

  assertConfigProjected(): void {
    if (!this._owner.value || this._transitioning.value || this._area?.backup) {
      throw new Error('Sync settings transition is not settled');
    }
  }

  /** Resolves after the first ownership decision, before Angular starts. */
  async start(): Promise<void> {
    let beforeAppInit = true;
    let finishInitial!: () => void;
    const initial = new Promise<void>((resolve) => (finishInitial = resolve));
    const hold = new Promise<never>(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const locks = (navigator as Partial<Navigator>).locks;
      if (!locks) return;
      const takeOwnership = async (allowNew: boolean): Promise<void> => {
        try {
          const inventory = await indexedDB.databases();
          const clean = allowNew && beforeAppInit && inspectNewJournalArea(inventory);
          this._db = await openJournalAreaStore();
          const area = await readJournalArea(this._db);
          if (!area && clean && beforeAppInit) clearTimeout(timer);
          await this._record(
            area ?? {
              id: crypto.randomUUID(),
              clean: clean && beforeAppInit,
              endpoint: null,
              subject: null,
              phase: 'paused',
            },
          );
          this._pausedGeneration = crypto.randomUUID();
          this._owner.next(true);
        } finally {
          finishInitial();
        }
        // The browser releases the lock when its owning document is destroyed.
        return hold;
      };
      const acquire = locks.request(AREA_LOCK, { ifAvailable: true }, (lock) => {
        if (lock) return takeOwnership(true);
        // Queue behind the actual owner. An already-started app cannot attest
        // that the storage it observes on handoff was initially empty.
        void locks.request(AREA_LOCK, () => takeOwnership(false)).catch(finishInitial);
        finishInitial();
        return undefined;
      });
      void acquire.catch(finishInitial);
      await Promise.race([
        initial,
        new Promise<void>((resolve) => (timer = setTimeout(resolve, 3000))),
      ]);
    } finally {
      beforeAppInit = false;
      clearTimeout(timer);
    }
  }

  async resume(
    loadCredential: () => Promise<JournalCredential | null>,
    restore: (backup: JournalSettingsBackup) => Promise<void>,
  ): Promise<void> {
    if (!this._owner.value) return;
    const id = ++this._attempt;
    this._beginTransition();
    let settled = false;
    try {
      if (this._localAppends.size && !(await this._settleLocalAppends(id))) return;
      const area = await this._serialize(async () => {
        const saved = this._area;
        if (!saved || !this._isCurrent(id)) return undefined;
        await this._recover(saved, restore);
        if (saved.phase !== 'active' || saved.backup || !this._isCurrent(id)) {
          return undefined;
        }
        await this._record({ ...saved, phase: 'paused' });
        return saved;
      });
      if (!this._isCurrent(id)) return;
      settled = true;
      if (!area) return;
      const credential = await loadCredential();
      if (!credential || !this._isCurrent(id)) return;
      const result = await admitJournalProfile(this._request(id, area, credential), {
        isCurrent: (attempt) => this._isCurrent(attempt),
        commitBinding: () =>
          this._serialize(async () => {
            this._assertCurrent(id);
            await this._record(area);
            this._assertCurrent(id);
          }),
      });
      if (this._isCurrent(id)) this._admission.next(result);
    } catch {
      settled = false;
      if (this._isCurrent(id)) this._admission.next(CLOSED);
    } finally {
      this._finishTransition(id, settled);
    }
  }

  async save(attempt: SaveAttempt): Promise<boolean> {
    if (!this._owner.value) return false;
    const id = ++this._attempt;
    const assertCurrent = (): void => {
      this._assertCurrent(id);
    };
    this._beginTransition();
    let settled = false;
    try {
      if (this._localAppends.size && !(await this._settleLocalAppends(id))) return false;
      const area = await this._serialize(async () => {
        const current = this._area;
        if (!current || !this._isCurrent(id)) return undefined;
        const recovered = await this._recover(current, attempt.restore);
        assertCurrent();
        const paused = { ...recovered, phase: 'paused' } as const;
        await this._record(paused);
        return paused;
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
      const transition = { started: false };
      const pinned = credential && (await this._pinEndpoint(area, credential, id));
      const result = pinned
        ? await admitJournalProfile(this._request(id, pinned, credential), {
            isCurrent: (candidateId) => this._isCurrent(candidateId),
            commitBinding: (binding) =>
              this._serialize(async () => {
                assertCurrent();
                transition.started = true;
                await this._persist(
                  pinned,
                  { ...pinned, clean: false, subject: binding.userId, phase: 'active' },
                  attempt,
                  credential,
                  assertCurrent,
                );
              }),
          })
        : CLOSED;
      assertCurrent();
      if (result.status !== 'ready' && !transition.started) {
        await saveOrdinary();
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

  private _pinEndpoint(
    area: JournalArea,
    credential: JournalCredential,
    id: number,
  ): Promise<JournalArea | undefined> {
    return this._serialize(async () => {
      this._assertCurrent(id);
      if (area.endpoint) return area;
      if (!area.clean) return undefined;
      const pinned = { ...area, endpoint: credential.endpoint };
      await this._record(pinned);
      return pinned;
    });
  }

  private _request(
    id: number,
    area: JournalArea,
    credential: JournalCredential,
  ): AdmissionRequest {
    return {
      ...credential,
      attemptId: id,
      area: {
        id: area.id,
        trustedEndpoint: area.endpoint ?? '',
        provenance:
          area.subject !== null
            ? ({ kind: 'bound', userId: area.subject } as const)
            : ({ kind: area.clean ? 'clean' : 'unknown' } as const),
      },
    };
  }

  private _isCurrent(id: number): boolean {
    return this._owner.value && id === this._attempt;
  }

  private _assertCurrent(id: number): void {
    if (!this._isCurrent(id)) throw new Error('Journal profile attempt was replaced');
  }

  private async _persist(
    paused: JournalArea,
    committed: JournalArea,
    attempt: SaveAttempt,
    credential: JournalCredential,
    assertCurrent: () => void,
  ): Promise<void> {
    const backup = await attempt.prepare();
    assertCurrent();
    const pending = { ...paused, backup };
    await this._record(pending);
    try {
      assertCurrent();
      const staged = await attempt.stage(credential, assertCurrent);
      assertCurrent();
      // Both stores are staged. Keep rollback live through the strict install
      // so a restart can recover the previous configuration at either barrier.
      await this._record({ ...pending, phase: 'active', installing: true });
      assertCurrent();
      await staged.install();
      assertCurrent();
      await this._record(committed);
      assertCurrent();
      staged.publish();
    } catch (error) {
      // If the last write committed but its acknowledgement lost the attempt,
      // re-arm recovery before restoring either store.
      this._area = pending;
      await this._recover(pending, attempt.restore);
      throw error;
    }
  }

  private async _recover(
    area: JournalArea,
    restore: (backup: JournalSettingsBackup) => Promise<void>,
  ): Promise<JournalArea> {
    const { backup } = area;
    if (!backup) return area;
    const pending = { ...area, installing: undefined, phase: 'paused' } as const;
    await this._record(pending);
    await restore(backup);
    const recovered = { ...pending, backup: undefined };
    await this._record(recovered);
    return recovered;
  }

  private async _record(area: JournalArea): Promise<void> {
    if (!this._db) throw new Error('Journal profile storage is unavailable');
    await writeJournalArea(this._db, area);
    this._area = area;
  }

  private _serialize<T>(write: () => Promise<T>): Promise<T> {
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
