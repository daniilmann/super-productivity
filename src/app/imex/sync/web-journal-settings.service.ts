import {
  inject,
  Injectable,
  provideAppInitializer,
  type ApplicationConfig,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  combineLatest,
  concatMap,
  distinctUntilChanged,
  filter,
  fromEvent,
  map,
  merge,
  shareReplay,
  withLatestFrom,
} from 'rxjs';
import { META_REDUCERS } from '@ngrx/store';
import { clearSessionKeyCache } from '@sp/sync-core';
import type { SuperSyncPrivateCfg } from '@sp/sync-providers/super-sync';
import { DataInitStateService } from '../../core/data-init/data-init-state.service';
import { SnackService } from '../../core/snack/snack.service';
import { T } from '../../t.const';
import { GlobalConfigService } from '../../features/config/global-config.service';
import { SyncConfig } from '../../features/config/global-config.model';
import { OperationCaptureService } from '../../op-log/capture/operation-capture.service';
import { StateSnapshotService } from '../../op-log/backup/state-snapshot.service';
import { SyncCredentialStore } from '../../op-log/sync-providers/credential-store.service';
import type { StagedJournalCredential } from '../../op-log/sync-providers/journal-credential-transition';
import { ActionType, isMultiEntityPayload } from '../../op-log/core/operation.types';
import { OperationLogStoreService } from '../../op-log/persistence/operation-log-store.service';
import { SyncProviderManager } from '../../op-log/sync-providers/provider-manager.service';
import { SyncProviderId } from '../../op-log/sync-providers/provider.const';
import { OperationWriteFlushService } from '../../op-log/sync/operation-write-flush.service';
import { SyncCycleGuardService } from '../../op-log/sync/sync-cycle-guard.service';
import { SyncWrapperService } from './sync-wrapper.service';
import { WEB_JOURNAL_SETTINGS } from './web-journal-settings.token';
import {
  JournalCredential,
  type JournalProfileReview,
  WEB_JOURNAL_PROFILE,
  WebJournalProfile,
} from './web-journal-profile';
import { sameJournalCredential } from './journal-profile-review';
import {
  publicSettings,
  unchangedJournalSaveRetry,
  type PersistJournalSettings,
} from './journal-profile-settings';
import {
  JournalProfileSyncReviewService,
  toJournalCredential,
} from './journal-profile-sync-review.service';
import { JournalSettingsBackup } from './web-journal-profile-store';

import {
  journalConfigProjection,
  WebJournalConfigProjection,
  WebJournalStateSnapshot,
} from './web-journal-config-projection';

const SUPER_SYNC = SyncProviderId.SuperSync;

export type { PersistJournalSettings } from './journal-profile-settings';

@Injectable()
export class WebJournalSettingsService {
  private readonly _profile = inject(WEB_JOURNAL_PROFILE);
  private readonly _config = inject(GlobalConfigService);
  private readonly _providers = inject(SyncProviderManager);
  private readonly _wrapper = inject(SyncWrapperService);
  private readonly _cycle = inject(SyncCycleGuardService);
  private readonly _writes = inject(OperationWriteFlushService);
  private readonly _capture = inject(OperationCaptureService);
  private readonly _ops = inject(OperationLogStoreService);
  private readonly _snack = inject(SnackService);
  private readonly _projection = inject(WebJournalConfigProjection);
  private readonly _review = inject(JournalProfileSyncReviewService);
  private _saving?: Promise<boolean>;
  readonly review$ = this._review.offers$;

  constructor() {
    this._review.observeFirstSync(() => {
      this._warn();
    });
    const owned$ = combineLatest([
      inject(DataInitStateService).isAllDataLoadedInitially$,
      this._profile.ownership$,
    ]).pipe(
      filter(([loaded, owner]) => loaded && owner),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
    this._profile.exchangePolicyChanges$
      .pipe(
        map(() => this._profile.isTransitioning),
        distinctUntilChanged(),
        filter(Boolean),
        takeUntilDestroyed(),
      )
      .subscribe(() => {
        this._wrapper.disconnectWebSocket(true);
      });
    merge(
      owned$.pipe(map(() => false)),
      fromEvent(window, 'online').pipe(
        withLatestFrom(owned$),
        map(() => true),
      ),
    )
      .pipe(
        concatMap(async (networkReturned) => {
          if (networkReturned) {
            await this._saving;
            if (!this._profile.canResumeAfterNetworkReturn) return;
          }
          await this._profile.resume(
            async () => {
              if (!this._isSuperSyncEnabled()) return null;
              await this._providers.invalidateCredentialCache(SUPER_SYNC);
              return toJournalCredential(
                await this._providers.getProviderConfig(SUPER_SYNC),
              );
            },
            (backup) => this._restore(backup),
            networkReturned,
          );
          if (this._isSuperSyncEnabled() && !this._profile.canExchange) this._warn();
        }),
        takeUntilDestroyed(),
      )
      .subscribe();
  }

  async save(
    form: SyncConfig,
    persist: PersistJournalSettings,
    review?: JournalProfileReview,
  ): Promise<boolean> {
    const settings = structuredClone(form);
    const isSuperSync = settings.syncProvider === SUPER_SYNC;
    const saving = this._profile.save({
      review,
      credential:
        isSuperSync && settings.isEnabled
          ? () => this._candidateCredential(settings, !!review)
          : undefined,
      drain: () => this._cycle.waitUntilFree(30000),
      prepare: this._readSettings,
      retryUnchanged: (previous, credential) =>
        unchangedJournalSaveRetry(
          settings,
          persist,
          previous,
          credential,
          async () => {
            await this._providers.invalidateCredentialCache(SUPER_SYNC);
            return this._readSettings();
          },
          toJournalCredential(previous.privateConfig),
        ),
      stage: (credential, assertCurrent) =>
        this._stageVerified(settings, credential, persist, assertCurrent, review),
      savePublicAndOrdinary: async (assertCurrent) => {
        await this._verifyLocalPersistence();
        const previousSeq = await this._ops.getLastSeq();
        assertCurrent();
        let expected: Partial<SyncConfig> | undefined;
        await persist(settings, {
          privateConfig: isSuperSync ? () => Promise.resolve() : undefined,
          publicConfig: (config) => {
            assertCurrent();
            expected = config;
            this._config.updateSection('sync', config);
          },
        });
        if (!expected) throw new Error('Sync settings were not written');
        await this._verifyConfigWrite(previousSeq, expected);
      },
      restore: (backup) => this._restore(backup),
    });
    this._saving = saving;
    const saved = await saving;
    if (this._saving === saving) this._saving = undefined;
    if (
      !saved ||
      (this._profile.hasBoundSubject && settings.isEnabled && !this._profile.canExchange)
    ) {
      this._warn(review);
    }
    return saved;
  }

  private _readSettings = async (): Promise<JournalSettingsBackup> => {
    const config = this._config.sync();
    if (!config) throw new Error('Sync configuration is unavailable');
    return {
      publicConfig: publicSettings(config),
      privateConfig: await this._providers.getProviderConfig(SUPER_SYNC),
      restorePrivateConfig: true,
    };
  };

  private async _candidateCredential(
    settings: SyncConfig,
    reviewed: boolean,
  ): Promise<JournalCredential | null> {
    await this._verifyLocalPersistence();
    if (
      !reviewed &&
      (await this._ops.getLatestFullStateOp()) &&
      !this._profile.hasBoundSubject
    ) {
      return null;
    }
    const previous = await this._providers.getProviderConfig(SUPER_SYNC);
    const candidate = toJournalCredential({
      baseUrl: settings.superSync?.baseUrl || previous?.baseUrl,
      accessToken: settings.superSync?.accessToken || previous?.accessToken,
    });
    return !reviewed ||
      (candidate && sameJournalCredential(candidate, toJournalCredential(previous)))
      ? candidate
      : null;
  }

  private async _stageVerified(
    settings: SyncConfig,
    credential: JournalCredential,
    persist: PersistJournalSettings,
    assertCurrent: () => void,
    review?: JournalProfileReview,
  ): Promise<StagedJournalCredential> {
    const { store, invalidate } = await this._credentialStore();
    const previous = await store.load();
    const previousSeq = await this._ops.getLastSeq();
    assertCurrent();
    // SuperSync keys the cursor by the saved URL, including any trailing slash.
    const baseUrl = (review && previous?.baseUrl) || credential.endpoint;
    let staged: StagedJournalCredential | undefined;
    let expected: Partial<SyncConfig> | undefined;
    let project: (() => void) | undefined;
    let encryptionChanged = false;
    await persist(
      {
        ...settings,
        superSync: {
          ...settings.superSync,
          baseUrl,
          accessToken: credential.bearerToken,
        },
      },
      {
        privateConfig: async (config) => {
          assertCurrent();
          const candidate = config as SuperSyncPrivateCfg;
          if (
            candidate.baseUrl !== baseUrl ||
            candidate.accessToken !== credential.bearerToken ||
            (review && toJournalCredential(candidate)?.endpoint !== credential.endpoint)
          ) {
            throw new Error(
              'Verified sync credential differs from the saved configuration',
            );
          }
          encryptionChanged = previous?.encryptKey !== candidate.encryptKey;
          staged = await store.journalTransition().stage(candidate);
        },
        publicConfig: (config) => {
          assertCurrent();
          expected = config;
          project = this._projection.stage(config);
        },
      },
    );
    if (!staged || !expected || !project) {
      throw new Error('Sync settings transition is incomplete');
    }
    await this._verifyConfigWrite(previousSeq, expected);
    const credentials = staged;
    const publishConfig = project;
    return {
      install: () => credentials.install(),
      publish: () => {
        if (review) this._review.clearPriorSync();
        invalidate();
        if (encryptionChanged) clearSessionKeyCache();
        credentials.publish();
        publishConfig();
        this._refreshProvider();
      },
    };
  }

  private async _credentialStore(): Promise<{
    store: SyncCredentialStore<SyncProviderId.SuperSync>;
    invalidate: () => void;
  }> {
    const provider = await this._providers.getProviderById(SUPER_SYNC);
    if (!(provider?.privateCfg instanceof SyncCredentialStore)) {
      throw new Error('SuperSync credential store is unavailable');
    }
    return {
      store: provider.privateCfg as SyncCredentialStore<SyncProviderId.SuperSync>,
      invalidate: () => provider.invalidateCredentialCache?.(),
    };
  }

  private _refreshProvider(): void {
    void this._providers.notifyCredentialsRotated(SUPER_SYNC).catch(() => {
      this._warn();
    });
  }

  private _isSuperSyncEnabled(): boolean {
    const cfg = this._config.sync();
    return cfg?.isEnabled === true && cfg.syncProvider === SUPER_SYNC;
  }

  private async _restore(backup: JournalSettingsBackup): Promise<void> {
    if (backup.restorePrivateConfig) {
      const { store, invalidate } = await this._credentialStore();
      await store.journalTransition().restore(backup.privateConfig);
      invalidate();
      clearSessionKeyCache();
      this._refreshProvider();
    }
    const previousSeq = await this._ops.getLastSeq();
    const config = publicSettings(backup.publicConfig);
    const publish = this._projection.stage(config);
    await this._verifyConfigWrite(previousSeq, config, true);
    const before = this._config.sync();
    if (!before || JSON.stringify(publicSettings(before)) !== JSON.stringify(config)) {
      publish();
    }
  }

  private async _verifyConfigWrite(
    previousSeq: number,
    expected: Partial<SyncConfig>,
    restoring = false,
  ): Promise<void> {
    if (restoring) await this._writes.flushPendingWrites();
    else await this._verifyLocalPersistence();
    const entries = await this._ops.getOpsAfterSeq(previousSeq);
    const hasWrite = entries.some(
      ({ source, op }) =>
        source === 'local' &&
        op.actionType === ActionType.GLOBAL_CONFIG_UPDATE_SECTION &&
        op.entityId === 'sync' &&
        isMultiEntityPayload(op.payload) &&
        JSON.stringify(op.payload.actionPayload.sectionCfg) === JSON.stringify(expected),
    );
    if (!hasWrite) throw new Error('Sync configuration write was not confirmed');
  }

  private async _verifyLocalPersistence(): Promise<void> {
    await this._writes.flushPendingWrites();
    if (this._capture.hasUnrecoveredPersistFailure()) {
      throw new Error('Sync configuration could not be saved');
    }
  }

  private _warn(review?: JournalProfileReview): void {
    this._snack.open({
      type: 'WARNING',
      msg: review ? T.F.SYNC.S.JOURNAL_REVIEW_PAUSED : T.F.SYNC.S.JOURNAL_PROFILE_PAUSED,
    });
  }
}

@Injectable()
class WebJournalSyncCycleGuard extends SyncCycleGuardService {
  private readonly _providers = inject(SyncProviderManager);
  private readonly _profile = inject(WEB_JOURNAL_PROFILE);

  override get finishActiveCycleBeforeMutation(): boolean {
    return this._profile.isReplacingState;
  }

  override canConnectWebSocket(configEpoch: number): boolean {
    return (
      this._profile.canExchange &&
      !this._providers.isJournalManualSyncOnly &&
      configEpoch === this._providers.configEpoch
    );
  }

  override tryBegin(): boolean {
    const provider = this._providers.getActiveProvider();
    return !!provider && super.tryBegin({ provider, epoch: this._providers.syncEpoch });
  }
}

export const webJournalSettingsProviders = async (
  isWeb: boolean,
): Promise<ApplicationConfig['providers']> => {
  if (!isWeb) return [];
  const profile = new WebJournalProfile();
  await profile.start().catch(() => undefined);
  return journalSettingsProviders(profile);
};

export const journalSettingsProviders = (
  profile: WebJournalProfile,
): ApplicationConfig['providers'] => [
  { provide: WEB_JOURNAL_PROFILE, useValue: profile },
  WebJournalSettingsService,
  { provide: WEB_JOURNAL_SETTINGS, useExisting: WebJournalSettingsService },
  WebJournalConfigProjection,
  { provide: META_REDUCERS, useValue: journalConfigProjection, multi: true },
  { provide: StateSnapshotService, useClass: WebJournalStateSnapshot },
  { provide: SyncCycleGuardService, useClass: WebJournalSyncCycleGuard },
  provideAppInitializer(() => {
    inject(WebJournalSettingsService);
  }),
];
