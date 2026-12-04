import { WeeklyOpsFreshness } from '../../op-log/persistence/weekly-ops-freshness.service';
import { inject, Injectable, Injector } from '@angular/core';
import { SyncCycleGuardService } from '../../op-log/sync/sync-cycle-guard.service';
import { SyncEpochChangedError } from '../../op-log/core/errors/sync-errors';
import { SyncProviderManager } from '../../op-log/sync-providers/provider-manager.service';
import type { AppDataComplete } from '../../op-log/model/model-config';
import { GlobalConfigService } from '../../features/config/global-config.service';
import { withLocalOnlySyncSettings } from '../../features/config/local-only-sync-settings.util';
import { SyncWrapperService } from './sync-wrapper.service';
import { WEB_JOURNAL_PROFILE } from './web-journal-profile';
import type { JournalArea } from './web-journal-profile-store';

@Injectable({ providedIn: 'root' })
export class JournalStateTransitionService {
  private readonly _profile = inject(WEB_JOURNAL_PROFILE, { optional: true });
  private readonly _injector = inject(Injector);

  get isManaged(): boolean {
    return this._profile !== null;
  }

  get configEpoch(): number | undefined {
    return this._profile
      ? this._injector.get(SyncProviderManager).configEpoch
      : undefined;
  }

  stamp<T>(trigger: T): readonly [T, number | undefined] {
    return [trigger, this.configEpoch];
  }

  canRunAutomaticSync(epoch: number | undefined): boolean {
    if (!this._profile) return true;
    const providers = this._injector.get(SyncProviderManager);
    return epoch === providers.configEpoch && !providers.isJournalManualSyncOnly;
  }

  async checkUploadReset(
    provider: { providerMode: string },
    response: { latestSeq: number },
    lastKnown: number,
  ): Promise<void> {
    if (
      this.isManaged &&
      provider.providerMode === 'superSyncOps' &&
      response.latestSeq < lastKnown
    ) {
      await this.pauseAfterReset(this._injector.get(SyncProviderManager));
    }
  }

  async pauseAfterReset(providers: SyncProviderManager): Promise<void> {
    if (!this._profile) return;
    const epoch = providers.syncEpoch;
    await this._profile.replaceState(
      'reset',
      () => Promise.resolve(),
      (run) => run(),
      false,
    );
    providers.bumpSyncEpoch('observed journal server reset');
    throw new SyncEpochChangedError(epoch, providers.syncEpoch, 'server reset');
  }

  preserveLocalSettings(data: AppDataComplete): AppDataComplete {
    if (!this._profile) return data;
    const local = this._injector.get(GlobalConfigService).sync();
    if (!local) return data;
    const sync = withLocalOnlySyncSettings(data.globalConfig.sync, local);
    return { ...data, globalConfig: { ...data.globalConfig, sync } };
  }

  async runExchange<T>(operation: () => Promise<T>): Promise<T> {
    if (!this._profile) return operation();
    const guard = this._injector.get(SyncCycleGuardService);
    if (!guard.tryBegin()) throw new Error('Journal profile exchange is unavailable');
    try {
      return await operation();
    } finally {
      guard.end();
    }
  }

  beginImport(): ReturnType<WeeklyOpsFreshness['beginImport']> {
    return this._injector.get(WeeklyOpsFreshness).beginImport();
  }

  commitImport(...args: Parameters<WeeklyOpsFreshness['commitImport']>): Promise<void> {
    return this._injector.get(WeeklyOpsFreshness).commitImport(...args);
  }

  importAdapter<T extends unknown[]>(
    operation: (...args: T) => Promise<void>,
  ): (...args: T) => Promise<void> {
    return (...args) => {
      const isOwnStateRestore = args[6] === true;
      return this.run(
        isOwnStateRestore ? 'restore' : 'import',
        () => operation(...args),
        isOwnStateRestore,
      );
    };
  }

  run<T>(
    reason: Exclude<NonNullable<JournalArea['replacement']>, 'reset'>,
    operation: () => Promise<T>,
    isOwnDeviceRestore = false,
  ): Promise<T> {
    const profile = this._profile;
    if (!profile && reason !== 'clean-slate' && reason !== 'rotation') return operation();
    const wrapper = this._injector.get(SyncWrapperService);
    if (!profile) return wrapper.runWithSyncBlocked(operation);
    const keepAdmission =
      reason !== 'import' && !(isOwnDeviceRestore && profile.hasBoundSubject);
    return profile.replaceState(
      reason,
      operation,
      (run) => wrapper.runWithSyncBlocked(run),
      keepAdmission,
    );
  }
}
