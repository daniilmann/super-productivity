import { inject } from '@angular/core';
import { WEB_JOURNAL_PROFILE } from '../../imex/sync/web-journal-profile';
import {
  combineLatest,
  distinctUntilChanged,
  map,
  of,
  shareReplay,
  type BehaviorSubject,
  type Observable,
} from 'rxjs';
import { SyncProviderId } from './provider.const';
import type { SyncProviderBase } from './provider.interface';
import type { WebJournalProfile } from '../../imex/sync/web-journal-profile';

export const journalActiveProvider =
  (profile: WebJournalProfile | null, activeId: BehaviorSubject<SyncProviderId | null>) =>
  (
    provider: SyncProviderBase<SyncProviderId> | null,
  ): SyncProviderBase<SyncProviderId> | null => {
    if (
      profile &&
      (provider?.id !== activeId.value ||
        !profile.canExchangeWith(provider?.id === SyncProviderId.SuperSync))
    )
      return null;
    return provider;
  };

export const journalProviderReady = (
  ready: Observable<boolean>,
  profile: WebJournalProfile | null,
  active: () => boolean,
): Observable<boolean> =>
  combineLatest([ready, profile?.exchangePolicyChanges$ ?? of(true)]).pipe(
    map(([value]) => value && (!profile || active())),
    distinctUntilChanged(),
    shareReplay(1),
  );

export class JournalProviderGuard {
  readonly profile = inject(WEB_JOURNAL_PROFILE, { optional: true });
  private readonly _active: ReturnType<typeof journalActiveProvider>;

  constructor(activeId: BehaviorSubject<SyncProviderId | null>) {
    this._active = journalActiveProvider(this.profile, activeId);
  }

  active(
    provider: SyncProviderBase<SyncProviderId> | null,
  ): SyncProviderBase<SyncProviderId> | null {
    return this._active(provider);
  }
}
