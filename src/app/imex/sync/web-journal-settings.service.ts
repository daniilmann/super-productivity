import {
  inject,
  Injectable,
  provideAppInitializer,
  type ApplicationConfig,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { combineLatest, filter } from 'rxjs';
import {
  SUPER_SYNC_DEFAULT_BASE_URL,
  type SuperSyncPrivateCfg,
} from '@sp/sync-providers/super-sync';
import { DataInitStateService } from '../../core/data-init/data-init-state.service';
import { SnackService } from '../../core/snack/snack.service';
import { GlobalConfigService } from '../../features/config/global-config.service';
import { SyncConfig } from '../../features/config/global-config.model';
import { OperationCaptureService } from '../../op-log/capture/operation-capture.service';
import { ActionType, isMultiEntityPayload } from '../../op-log/core/operation.types';
import { OperationLogStoreService } from '../../op-log/persistence/operation-log-store.service';
import { SyncProviderManager } from '../../op-log/sync-providers/provider-manager.service';
import { SyncProviderId } from '../../op-log/sync-providers/provider.const';
import { OperationWriteFlushService } from '../../op-log/sync/operation-write-flush.service';
import { SyncCycleGuardService } from '../../op-log/sync/sync-cycle-guard.service';
import { SyncWrapperService } from './sync-wrapper.service';
import {
  JournalCredential,
  startWebJournalProfile,
  WEB_JOURNAL_PROFILE,
} from './web-journal-profile';
import {
  JournalPublicSettings,
  JournalSettingsBackup,
} from './web-journal-profile-store';

const SUPER_SYNC = SyncProviderId.SuperSync;

const toCredential = (
  config: Partial<Pick<SuperSyncPrivateCfg, 'baseUrl' | 'accessToken'>> | null,
): JournalCredential | null => {
  if (!config?.accessToken) return null;
  const endpoint = (config.baseUrl || SUPER_SYNC_DEFAULT_BASE_URL).replace(/\/$/, '');
  const url = new URL(endpoint);
  if (endpoint !== `${url.origin}${url.pathname.replace(/\/+$/, '')}`) return null;
  if (
    url.protocol !== 'https:' &&
    !(
      url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    )
  ) {
    return null;
  }
  return { endpoint, bearerToken: config.accessToken };
};

const publicSettings = (config: SyncConfig): JournalPublicSettings => ({
  isEnabled: config.isEnabled,
  syncProvider: config.syncProvider,
  syncInterval: config.syncInterval,
  isEncryptionEnabled: config.isEncryptionEnabled,
  isCompressionEnabled: config.isCompressionEnabled,
  isManualSyncOnly: config.isManualSyncOnly,
  isUseSplitSyncFiles: config.isUseSplitSyncFiles,
});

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

  constructor() {
    combineLatest([
      inject(DataInitStateService).isAllDataLoadedInitially$,
      this._profile.ownership$,
    ])
      .pipe(
        filter(([loaded, owner]) => loaded && owner),
        takeUntilDestroyed(),
      )
      .subscribe(() => {
        void this._profile
          .resume(
            async () => {
              if (!this._isSuperSyncEnabled()) return null;
              await this._providers.invalidateCredentialCache(SUPER_SYNC);
              return toCredential(await this._providers.getProviderConfig(SUPER_SYNC));
            },
            (backup) => this._restore(backup),
          )
          .then(() => {
            if (this._isSuperSyncEnabled() && !this._profile.canExchange) this._warn();
          });
      });
  }

  async save(
    form: SyncConfig,
    persist: (
      settings: SyncConfig,
      writePrivate: boolean,
    ) => Promise<Partial<SyncConfig>>,
  ): Promise<boolean> {
    const settings = structuredClone(form);
    const disable = !settings.isEnabled && settings.syncProvider === SUPER_SYNC;
    const writePrivate = !disable && settings.syncProvider === SUPER_SYNC;
    const saved = await this._profile.save({
      disable,
      credential: async () => {
        if (!writePrivate) return null;
        await this._verifyLocalPersistence();
        const fullState = await this._ops.getLatestFullStateOp();
        if (fullState && !this._profile.hasBoundSubject) return null;
        const previous = await this._providers.getProviderConfig(SUPER_SYNC);
        return toCredential({
          baseUrl: settings.superSync?.baseUrl || previous?.baseUrl,
          accessToken: settings.superSync?.accessToken || previous?.accessToken,
        });
      },
      drain: async () => {
        const idle = await this._cycle.waitUntilFree(30000);
        this._wrapper.disconnectWebSocket();
        return idle;
      },
      prepare: async () => {
        const config = this._config.sync();
        if (!config) throw new Error('Sync configuration is unavailable');
        return {
          publicConfig: publicSettings(config),
          privateConfig: writePrivate
            ? await this._providers.getProviderConfig(SUPER_SYNC)
            : null,
          restorePrivateConfig: writePrivate,
        };
      },
      persist: async (credential) => {
        const previousSeq = await this._ops.getLastSeq();
        const verifiedSettings: SyncConfig = credential
          ? {
              ...settings,
              superSync: {
                ...settings.superSync,
                baseUrl: credential.endpoint,
                accessToken: credential.bearerToken,
              },
            }
          : settings;
        const expected = await persist(verifiedSettings, writePrivate);
        await this._verifyConfigWrite(previousSeq, expected);
      },
      restore: (backup) => this._restore(backup),
    });
    if (!saved) this._warn();
    return saved;
  }

  private _isSuperSyncEnabled(): boolean {
    const cfg = this._config.sync();
    return cfg?.isEnabled === true && cfg.syncProvider === SUPER_SYNC;
  }

  private async _restore(backup: JournalSettingsBackup): Promise<void> {
    if (backup.restorePrivateConfig) {
      if (backup.privateConfig) {
        await this._providers.setProviderConfig(SUPER_SYNC, backup.privateConfig);
      } else {
        const provider = await this._providers.getProviderById(SUPER_SYNC);
        if (!provider) throw new Error('SuperSync provider is unavailable');
        await provider.privateCfg.clear();
        await this._providers.invalidateCredentialCache(SUPER_SYNC);
      }
    }
    const previousSeq = await this._ops.getLastSeq();
    this._config.updateSection('sync', backup.publicConfig, true);
    await this._verifyConfigWrite(previousSeq, backup.publicConfig);
  }

  private async _verifyConfigWrite(
    previousSeq: number,
    expected: Partial<SyncConfig>,
  ): Promise<void> {
    await this._verifyLocalPersistence();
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

  private _warn(): void {
    this._snack.open({
      type: 'WARNING',
      isSkipTranslate: true,
      msg: 'Sync paused. Reopen Sync Settings and save with the original SuperSync account, or use a separate browser profile for another account.',
    });
  }
}

@Injectable()
class WebJournalSyncCycleGuard extends SyncCycleGuardService {
  private readonly _profile = inject(WEB_JOURNAL_PROFILE);

  override tryBegin(): boolean {
    return this._profile.canExchange && super.tryBegin();
  }
}

export const webJournalSettingsProviders = async (
  isWeb: boolean,
): Promise<ApplicationConfig['providers']> => {
  const profile = await startWebJournalProfile(isWeb);
  if (!profile) return [];
  return [
    { provide: WEB_JOURNAL_PROFILE, useValue: profile },
    WebJournalSettingsService,
    { provide: SyncCycleGuardService, useClass: WebJournalSyncCycleGuard },
    provideAppInitializer(() => {
      inject(WebJournalSettingsService);
    }),
  ];
};
