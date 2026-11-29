import { InjectionToken } from '@angular/core';
import { BehaviorSubject, distinctUntilChanged, map } from 'rxjs';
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

interface SaveAttempt {
  credential: () => Promise<JournalCredential | null>;
  disable: boolean;
  drain: () => Promise<boolean>;
  prepare: () => Promise<JournalSettingsBackup>;
  persist: (credential: JournalCredential | null) => Promise<void>;
  restore: (backup: JournalSettingsBackup) => Promise<void>;
}

export class WebJournalProfile {
  private readonly _owner = new BehaviorSubject(false);
  readonly ownership$ = this._owner.pipe(distinctUntilChanged());
  private readonly _admission = new BehaviorSubject<AdmissionResult>(CLOSED);
  readonly exchangeAllowed$ = this._admission.pipe(
    map((admission) => admission.status === 'ready'),
    distinctUntilChanged(),
  );

  private _area?: JournalArea;
  private _db?: Awaited<ReturnType<typeof openJournalAreaStore>>;
  private _attempt = 0;
  private _writes = Promise.resolve();

  get canExchange(): boolean {
    return this._owner.value && this._admission.value.status === 'ready';
  }

  get hasBoundSubject(): boolean {
    return this._area?.subject != null;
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
    try {
      const area = await this._serialize(async () => {
        const saved = this._area;
        if (!saved || !this._isCurrent(id)) return undefined;
        await this._recover(saved, restore);
        if (saved.phase !== 'active') return undefined;
        await this._record({ ...saved, phase: 'paused' });
        return saved;
      });
      if (!area || !this._isCurrent(id)) return;
      const credential = await loadCredential();
      if (!credential || !this._isCurrent(id)) return;
      const result = await admitJournalProfile(this._request(id, area, credential), {
        isCurrent: (attempt) => this._isCurrent(attempt),
        commitBinding: () =>
          this._serialize(async () => {
            if (!this._isCurrent(id))
              throw new Error('Journal profile attempt was replaced');
            await this._record(area);
          }),
      });
      if (this._isCurrent(id)) this._admission.next(result);
    } catch {
      if (this._isCurrent(id)) this._admission.next(CLOSED);
    }
  }

  async save(attempt: SaveAttempt): Promise<boolean> {
    const id = ++this._attempt;
    this._admission.next(CLOSED);
    try {
      const area = await this._serialize(async () => {
        const current = this._area;
        if (!current || !this._isCurrent(id)) return undefined;
        await this._recover(current, attempt.restore);
        const paused = { ...current, backup: undefined, phase: 'paused' } as const;
        await this._record(paused);
        return paused;
      });
      if (!area || !this._isCurrent(id) || !(await attempt.drain())) return false;
      if (attempt.disable) {
        return await this._serialize(async () => {
          if (!this._isCurrent(id)) return false;
          await this._persist(area, area, attempt, id, null);
          return this._isCurrent(id);
        });
      }

      const credential = await attempt.credential();
      if (!credential || !this._isCurrent(id)) return false;
      const pinned = await this._serialize(async () => {
        if (!this._isCurrent(id)) return undefined;
        if (area.endpoint || !area.clean) return area;
        const next = { ...area, endpoint: credential.endpoint };
        await this._record(next);
        return next;
      });
      if (!pinned?.endpoint) return false;
      const result = await admitJournalProfile(this._request(id, pinned, credential), {
        isCurrent: (candidateId) => this._isCurrent(candidateId),
        commitBinding: (binding) =>
          this._serialize(() =>
            this._persist(
              pinned,
              { ...pinned, clean: false, subject: binding.userId, phase: 'active' },
              attempt,
              binding.attemptId,
              credential,
            ),
          ),
      });
      if (!this._isCurrent(id)) return false;
      this._admission.next(result);
      return result.status === 'ready';
    } catch {
      return false;
    }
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

  private async _persist(
    paused: JournalArea,
    committed: JournalArea,
    attempt: SaveAttempt,
    id: number,
    credential: JournalCredential | null,
  ): Promise<void> {
    if (!this._isCurrent(id)) throw new Error('Journal profile attempt was replaced');
    const backup = await attempt.prepare();
    if (!this._isCurrent(id)) throw new Error('Journal profile attempt was replaced');
    const pending = { ...paused, backup };
    await this._record(pending);
    try {
      if (!this._isCurrent(id)) throw new Error('Journal profile attempt was replaced');
      await attempt.persist(credential);
      if (!this._isCurrent(id)) throw new Error('Journal profile attempt was replaced');
      await this._record(committed);
    } catch (error) {
      await this._recover(pending, attempt.restore);
      throw error;
    }
  }

  private async _recover(
    area: JournalArea,
    restore: (backup: JournalSettingsBackup) => Promise<void>,
  ): Promise<void> {
    if (area.backup) {
      await restore(area.backup);
      await this._record({ ...area, backup: undefined });
    }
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

export const startWebJournalProfile = async (
  isWeb: boolean,
): Promise<WebJournalProfile | null> => {
  if (!isWeb) return null;
  const profile = new WebJournalProfile();
  await profile.start().catch(() => undefined);
  return profile;
};
