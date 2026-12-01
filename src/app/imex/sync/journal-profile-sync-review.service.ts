import { inject, Injectable } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  SUPER_SYNC_DEFAULT_BASE_URL,
  type SuperSyncPrivateCfg,
} from '@sp/sync-providers/super-sync';
import { combineLatest, concatMap, filter, map, of, switchMap } from 'rxjs';
import { GlobalConfigService } from '../../features/config/global-config.service';
import { SyncProviderManager } from '../../op-log/sync-providers/provider-manager.service';
import { SyncProviderId } from '../../op-log/sync-providers/provider.const';
import { SuperSyncStatusService } from '../../op-log/sync/super-sync-status.service';
import { SyncWrapperService } from './sync-wrapper.service';
import { WEB_JOURNAL_PROFILE, type JournalCredential } from './web-journal-profile';

const SUPER_SYNC = SyncProviderId.SuperSync;

export const toJournalCredential = (
  config: Partial<Pick<SuperSyncPrivateCfg, 'baseUrl' | 'accessToken'>> | null,
): JournalCredential | null => {
  if (!config?.accessToken) return null;
  const endpoint = (config.baseUrl || SUPER_SYNC_DEFAULT_BASE_URL).replace(/\/$/, '');
  if (!URL.canParse(endpoint)) return null;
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

@Injectable({ providedIn: 'root' })
export class JournalProfileSyncReviewService {
  private readonly _profile = inject(WEB_JOURNAL_PROFILE);
  private readonly _providers = inject(SyncProviderManager);
  private readonly _status = inject(SuperSyncStatusService);
  private readonly _wrapper = inject(SyncWrapperService);

  readonly offers$ = combineLatest([
    this._profile.exchangePolicyChanges$,
    inject(GlobalConfigService).sync$,
  ]).pipe(
    filter(() => !this._profile.isTransitioning),
    switchMap(([, config]) =>
      this._profile.canReview && config.syncProvider === SUPER_SYNC
        ? this._providers
            .getProviderConfig(SUPER_SYNC)
            .then(toJournalCredential)
            .then(
              (credential) =>
                credential ? this._profile.offerReview(credential) : undefined,
              () => undefined,
            )
        : of(undefined),
    ),
  );

  observeFirstSync(onError: () => void): void {
    combineLatest([
      this._wrapper.superSyncIsConfirmedInSync$,
      this._wrapper.isSyncInProgress$,
      this._providers.syncStatus$,
    ])
      .pipe(
        filter(
          ([confirmed, syncing, status]) =>
            confirmed &&
            !syncing &&
            status === 'IN_SYNC' &&
            this._status.isConfirmedInSync(),
        ),
        map(() => this._profile.exchangeEpoch),
        concatMap((epoch) => this._profile.finishReviewSync(epoch).catch(onError)),
        takeUntilDestroyed(),
      )
      .subscribe();
  }

  clearPriorSync = (): void => {
    this._status.clearScope();
  };
}
