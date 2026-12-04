import { TestBed } from '@angular/core/testing';
import { filter, firstValueFrom } from 'rxjs';
import { SyncConfig } from '../../features/config/global-config.model';
import { createWebdavProvider } from '../../op-log/sync-providers/file-based/webdav/webdav';
import { createSuperSyncProvider } from '../../op-log/sync-providers/super-sync/super-sync';
import {
  BOUND,
  CANDIDATE_PRIVATE,
  CANDIDATE_PUBLIC,
  exactFields,
  PREVIOUS_PRIVATE,
  PREVIOUS_PUBLIC,
  sameFields,
  SUPER_SYNC,
  UNBOUND,
  WEBDAV,
  WebJournalSaveFixture,
} from './web-journal-settings.setup.fork.spec';

const WEBDAV_FORM: SyncConfig = {
  isEnabled: true,
  syncProvider: WEBDAV,
  syncInterval: 180_000,
  isManualSyncOnly: true,
  isCompressionEnabled: false,
  webDav: {
    baseUrl: 'https://example.invalid/webdav',
    userName: 'fixture-user',
    password: 'fixture-password',
    syncFolderPath: '/fixture-folder',
  },
};

type DurableLayer = 'private credentials' | 'global config' | 'transition marker';
type Layer = DurableLayer | 'final publication';
type WriteOutcome = 'commit' | 'abort';

// IDB writes use the runner's per-spec database. Keep a real transaction
// pending so releasing a test barrier commits or aborts the queued requests.
class WriteBarrier {
  readonly reached: Promise<Layer>;
  readonly released: Promise<WriteOutcome>;
  private _enter!: (layer: Layer) => void;
  private _release!: (outcome: WriteOutcome) => void;
  private _outcome?: WriteOutcome;

  constructor(readonly layer: Layer) {
    this.reached = new Promise((resolve) => (this._enter = resolve));
    this.released = new Promise((resolve) => (this._release = resolve));
  }

  enter(): void {
    this._enter(this.layer);
  }

  release(outcome: WriteOutcome): void {
    this._outcome = outcome;
    this._release(outcome);
  }

  hold(store: IDBObjectStore, key: IDBValidKey): void {
    const keepAlive = (): void => {
      if (this._outcome === 'abort') {
        store.transaction.abort();
      } else if (!this._outcome) {
        store.get(key).addEventListener('success', keepAlive, { once: true });
      }
    };
    keepAlive();
    this.enter();
  }
}

describe('web journal settings Save', () => {
  let fixture: WebJournalSaveFixture;
  let barriers: Map<DurableLayer, WriteBarrier>;
  let committed: Set<DurableLayer>;
  let publications: { candidate: boolean; exact: boolean; durable: boolean }[];

  beforeEach(() => {
    fixture = new WebJournalSaveFixture();
    barriers = new Map();
    committed = new Set();
    publications = [];
    fixture.beforeCandidateGlobalWrite = async () => {
      const barrier = barriers.get('global config');
      barriers.delete('global config');
      if (barrier) {
        barrier.enter();
        if ((await barrier.released) === 'abort') {
          throw new Error('Synthetic global write failure');
        }
      }
    };
    fixture.afterCandidateGlobalWrite = () => {
      committed.add('global config');
    };
  });

  for (const area of [BOUND, UNBOUND]) {
    const isBound = area.subject !== null;
    it(`saves WebDAV and local settings with ${isBound ? 'a bound' : 'an unbound'} profile`, async () => {
      if (!isBound)
        fixture.durablePublic = {
          ...PREVIOUS_PUBLIC,
          isEnabled: false,
          syncProvider: null,
        };
      await fixture.seed(area);
      await fixture.boot();
      expect(fixture.profile.hasBoundSubject).toBe(isBound);
      if (isBound) {
        expect(fixture.profile.canExchange).toBeTrue();
        await fixture.superSync.setLastServerSeq(37);
      }
      fixture.statusChecks.length = 0;
      fixture.fetchStatus.calls.reset();

      expect(await fixture.settings.updateSettingsFromForm(WEBDAV_FORM, true)).toBeTrue();
      const { webDav, ...expectedPublic } = WEBDAV_FORM;
      expect(sameFields(fixture.config.sync(), expectedPublic))
        .withContext('ordinary public fields are readable')
        .toBeTrue();
      expect(sameFields(fixture.durablePublic, expectedPublic))
        .withContext('ordinary public fields are durable')
        .toBeTrue();
      expect(
        !!webDav && sameFields(await fixture.providers.getProviderConfig(WEBDAV), webDav),
      )
        .withContext('ordinary private settings are readable')
        .toBeTrue();
      expect(
        !!webDav && sameFields(await createWebdavProvider().privateCfg.load(), webDav),
      )
        .withContext('ordinary private settings are durable')
        .toBeTrue();
      expect(fixture.fetchStatus.calls.count()).toBe(0);

      if (isBound) {
        await fixture.expectPaused();
        expect(
          await fixture.settings.updateSettingsFromForm(PREVIOUS_PUBLIC, true),
        ).toBeTrue();
        expect(fixture.statusChecks).toEqual(['previous']);
        expect(
          sameFields(
            await fixture.providers.getProviderConfig(SUPER_SYNC),
            PREVIOUS_PRIVATE,
          ),
        )
          .withContext('verified return reuses the stored SuperSync settings')
          .toBeTrue();
        expect(fixture.profile.canExchange).toBeTrue();
        expect(await fixture.superSync.getLastServerSeq()).toBe(37);
      } else {
        const providers = fixture.providers;
        expect(fixture.profile.canExchange).toBeFalse();
        const ready = await firstValueFrom(
          providers.isProviderReady$.pipe(filter(Boolean)),
        );
        expect(ready).toBeTrue();
        expect(providers.getActiveProvider()?.id).toBe(WEBDAV);
        spyOn(providers, 'getLastSyncedProviderId').and.returnValue(null);
        const rememberProvider = spyOn(providers, 'setLastSyncedProviderId');
        await fixture.expectOrdinaryWebdavSync();
        expect(rememberProvider).toHaveBeenCalledOnceWith(WEBDAV);
        expect(fixture.fetchStatus).not.toHaveBeenCalled();
      }
    });
  }

  it('keeps the non-owning tab readable and denies changes and exchange', async () => {
    await fixture.seed(BOUND);
    await fixture.boot(false);
    expect(await firstValueFrom(fixture.profile.ownership$)).toBeFalse();
    expect(
      sameFields(await fixture.providers.getProviderConfig(SUPER_SYNC), PREVIOUS_PRIVATE),
    ).toBeTrue();
    expect(await fixture.settings.updateSettingsFromForm(WEBDAV_FORM, true)).toBeFalse();
    expect(exactFields(fixture.config.sync(), PREVIOUS_PUBLIC)).toBeTrue();
    expect((await fixture.providers.getProviderConfig(WEBDAV)) === null).toBeTrue();
    expect(fixture.entries.length).toBe(0);
    expect(fixture.fetchStatus.calls.count()).toBe(0);
    await fixture.expectPaused();
  });

  const watchWrites = (
    layers: DurableLayer[],
    beforePublication?: WriteBarrier,
  ): WriteBarrier[] => {
    const stops = layers.map((layer) => new WriteBarrier(layer));
    layers.forEach((layer, index) => barriers.set(layer, stops[index]));
    let finalMarker: IDBTransaction | undefined;
    if (beforePublication) {
      // The runner has committed the transaction when it dispatches `complete`.
      // Delay delivery of its acknowledgement to Save without changing the write.
      const dispatch = Reflect.get(IDBTransaction.prototype, 'dispatchEvent');
      spyOn(IDBTransaction.prototype, 'dispatchEvent').and.callFake(function (
        this: IDBTransaction,
        event: Event,
      ): boolean {
        if (this !== finalMarker || event.type !== 'complete') {
          return dispatch.call(this, event);
        }
        committed.add('transition marker');
        beforePublication.enter();
        void beforePublication.released.then(() => dispatch.call(this, event));
        return true;
      });
    }
    const put = Reflect.get(IDBObjectStore.prototype, 'put');
    spyOn(IDBObjectStore.prototype, 'put').and.callFake(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ): IDBRequest<IDBValidKey> {
      const request = put.call(this, value, key);
      if (typeof value !== 'object' || value === null || key === undefined)
        return request;
      const layer =
        this.name === 'credentials' &&
        sameFields(value, { accessToken: CANDIDATE_PRIVATE.accessToken })
          ? 'private credentials'
          : this.name === 'profile' && sameFields(value, { phase: 'active' })
            ? 'transition marker'
            : undefined;
      if (layer) {
        if (layer === 'transition marker' && beforePublication) {
          finalMarker = this.transaction;
        } else {
          this.transaction.addEventListener('complete', () => committed.add(layer), {
            once: true,
          });
        }
        barriers.get(layer)?.hold(this, key);
        barriers.delete(layer);
      }
      return request;
    });
    return stops;
  };

  const saveCandidate = (): ReturnType<typeof fixture.settings.updateSettingsFromForm> =>
    fixture.settings.updateSettingsFromForm(
      {
        ...CANDIDATE_PUBLIC,
        superSync: { accessToken: CANDIDATE_PRIVATE.accessToken },
      },
      true,
    );

  const expectPreviousPrivate = async (): Promise<void> => {
    expect(
      exactFields(
        await fixture.providers.getProviderConfig(SUPER_SYNC),
        PREVIOUS_PRIVATE,
      ),
    )
      .withContext('getProviderConfig still serves the previous credential')
      .toBeTrue();
    expect(exactFields(await fixture.superSync.privateCfg.load(), PREVIOUS_PRIVATE))
      .withContext('direct load still serves the previous credential')
      .toBeTrue();
  };

  const observePublication = (): void => {
    fixture.superSync.privateCfg.onConfigChange?.(({ privateCfg }) => {
      publications.push({
        candidate: privateCfg.accessToken === CANDIDATE_PRIVATE.accessToken,
        exact: exactFields(privateCfg, CANDIDATE_PRIVATE),
        durable: committed.size === 3,
      });
    });
  };

  it('keeps a verified same-account candidate private until all durable writes settle', async () => {
    await fixture.seed(BOUND);
    await fixture.boot();
    expect(fixture.profile.canExchange).toBeTrue();
    fixture.statusChecks.length = 0;
    const beforePublication = new WriteBarrier('final publication');
    const stops = [
      ...watchWrites(
        ['private credentials', 'global config', 'transition marker'],
        beforePublication,
      ),
      beforePublication,
    ];
    observePublication();
    const publicConfigPublications: boolean[] = [];
    const exchangeOpenings: boolean[] = [];
    const publicWatcher = fixture.config.sync$.subscribe((value) => {
      if (!exactFields(value, PREVIOUS_PUBLIC)) {
        publicConfigPublications.push(
          exactFields(value, CANDIDATE_PUBLIC) && committed.size === 3,
        );
      }
    });
    const exchangeWatcher = fixture.profile.exchangeAllowed$.subscribe((allowed) => {
      if (allowed) exchangeOpenings.push(committed.size === 3);
    });
    exchangeOpenings.length = 0;
    const saving = saveCandidate();
    const finished = saving.then(() => 'finished' as const);
    const remaining = new Set(stops);
    try {
      while (remaining.size) {
        const layer = await Promise.race([
          finished,
          ...Array.from(remaining, (stop) => stop.reached),
        ]);
        if (layer === 'finished') break;
        const stop = stops.find((entry) => entry.layer === layer);
        if (!stop) throw new Error('Unexpected checkpoint');
        await expectPreviousPrivate();
        expect(publications.length)
          .withContext(`credential notifications during ${layer}`)
          .toBe(0);
        expect(exactFields(fixture.config.sync(), PREVIOUS_PUBLIC))
          .withContext(`previous public config during ${layer}`)
          .toBeTrue();
        await fixture.expectPaused();
        remaining.delete(stop);
        stop.release('commit');
      }
      expect(remaining.size).withContext('all durable checkpoints exercised').toBe(0);
      expect(await saving).toBeTrue();
      expect(fixture.statusChecks).toEqual(['candidate']);
      expect(publications).toEqual([{ candidate: true, exact: true, durable: true }]);
      expect(publicConfigPublications).toEqual([true]);
      expect(exchangeOpenings).toEqual([true]);
      expect(
        exactFields(
          await fixture.providers.getProviderConfig(SUPER_SYNC),
          CANDIDATE_PRIVATE,
        ),
      ).toBeTrue();
      expect(
        exactFields(await fixture.superSync.privateCfg.load(), CANDIDATE_PRIVATE),
      ).toBeTrue();
      expect(
        exactFields(await createSuperSyncProvider().privateCfg.load(), CANDIDATE_PRIVATE),
      )
        .withContext('a fresh credential reader serves the committed configuration')
        .toBeTrue();
      expect(exactFields(fixture.config.sync(), CANDIDATE_PUBLIC)).toBeTrue();
      expect(exactFields(fixture.durablePublic, CANDIDATE_PUBLIC)).toBeTrue();
      expect(fixture.profile.canExchange).toBeTrue();
    } finally {
      publicWatcher.unsubscribe();
      exchangeWatcher.unsubscribe();
      remaining.forEach((stop) => {
        stop.release('abort');
      });
      await saving;
    }
  });

  for (const layer of [
    'private credentials',
    'global config',
    'transition marker',
  ] as const) {
    it(`recovers the previous settings on restart after failure of the ${layer} write`, async () => {
      await fixture.seed(BOUND);
      await fixture.boot();
      expect(fixture.profile.canExchange).toBeTrue();
      const [stop] = watchWrites([layer]);
      observePublication();
      let sawNewPublicConfig = false;
      const publicWatcher = fixture.config.sync$.subscribe((value) => {
        sawNewPublicConfig ||= !exactFields(value, PREVIOUS_PUBLIC);
      });
      try {
        const saving = saveCandidate();
        try {
          expect(await Promise.race([stop.reached, saving])).toBe(layer);
        } finally {
          stop.release('abort');
        }
        expect(await saving).toBeFalse();
      } finally {
        publicWatcher.unsubscribe();
      }

      expect(publications.some(({ candidate }) => candidate))
        .withContext('candidate was never notified')
        .toBeFalse();
      expect(sawNewPublicConfig)
        .withContext('public config never changed during the failed Save')
        .toBeFalse();
      await expectPreviousPrivate();
      expect(exactFields(fixture.config.sync(), PREVIOUS_PUBLIC)).toBeTrue();
      await fixture.expectPaused();

      TestBed.resetTestingModule();
      await fixture.boot();
      await expectPreviousPrivate();
      expect(exactFields(fixture.config.sync(), PREVIOUS_PUBLIC)).toBeTrue();
      await fixture.expectPaused();
    });
  }

  it('keeps legacy credential reads, callback and persistence without a transition', async () => {
    await fixture.seed(BOUND);
    await fixture.boot();
    const direct = fixture.superSync.privateCfg;
    const notifications: boolean[] = [];
    direct.onConfigChange?.(({ privateCfg }) => {
      notifications.push(sameFields(privateCfg, CANDIDATE_PRIVATE));
    });
    await direct.setComplete(CANDIDATE_PRIVATE);
    expect(notifications).toEqual([true]);
    expect(
      sameFields(
        await fixture.providers.getProviderConfig(SUPER_SYNC),
        CANDIDATE_PRIVATE,
      ),
    ).toBeTrue();
    expect(
      sameFields(await createSuperSyncProvider().privateCfg.load(), CANDIDATE_PRIVATE),
    ).toBeTrue();
  });
});
