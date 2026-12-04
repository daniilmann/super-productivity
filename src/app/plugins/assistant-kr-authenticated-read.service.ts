import { inject, Injectable } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import {
  combineLatest,
  distinctUntilChanged,
  filter,
  firstValueFrom,
  map,
  merge,
  shareReplay,
  skip,
  timeout,
} from 'rxjs';
import { SUPER_SYNC_DEFAULT_BASE_URL } from '@sp/sync-providers/super-sync';
import type { KrLine } from '../../../electron/assistant-exchange/kr-host-protocol';
import type { KrCapturePreload } from '../../../electron/assistant-exchange/kr-capture-protocol';
import { ClientIdService } from '../core/util/client-id.service';
import { DataInitStateService } from '../core/data-init/data-init-state.service';
import { HydrationStateService } from '../op-log/apply/hydration-state.service';
import { OperationCaptureService } from '../op-log/capture/operation-capture.service';
import { SyncProviderId } from '../op-log/sync-providers/provider.const';
import { SyncProviderManager } from '../op-log/sync-providers/provider-manager.service';
import type {
  OperationSyncCapable,
  SyncOperation,
} from '../op-log/sync-providers/provider.interface';
import {
  pinSuperSyncCursor,
  watchSuperSyncCursor,
} from '../op-log/sync-providers/super-sync/assistant-cursor-observation';
import type { SuperSyncPrivateCfg } from '../op-log/sync-providers/super-sync/super-sync';
import { WrappedProviderService } from '../op-log/sync-providers/wrapped-provider.service';
import { OperationEncryptionService } from '../op-log/sync/operation-encryption.service';
import {
  hasExactKrHead,
  hasSameKrHead,
  readAuthenticatedKrHistory,
  readKrGenesis,
} from './assistant-kr-authenticated-reader';
import { connectKrCapture } from './assistant-kr-capture-background';
import type { KrCapturePage, KrOwnPageCheck } from './assistant-kr-authenticated-reader';
import type { PluginUserDataState } from './plugin-persistence.model';
import { krReadbackLine, sameKrReadbackLine } from './assistant-kr-readback-format';
import type {
  KrHostObservation,
  KrReadAuthorityPort,
  KrReadAuthority,
} from './assistant-kr-readback-ports';
import { isKrStockId, readKrStockValues } from './assistant-kr-stock-read';
import { selectPluginUserDataFeatureState } from './store/plugin-user-data.reducer';

const sameStock = (
  previous: PluginUserDataState,
  current: PluginUserDataState,
): boolean =>
  previous.length === current.length &&
  current.every((entry, index) => entry === previous[index]);

const matchesScope = (line: KrLine, config: SuperSyncPrivateCfg | null): boolean => {
  if (!config?.isEncryptionEnabled || config.accessToken.length > 8192) return false;
  const url = new URL(config.baseUrl || SUPER_SYNC_DEFAULT_BASE_URL);
  if (url.protocol !== 'https:' || url.href !== line.httpsOrigin + '/') return false;
  const claims = config.accessToken
    .split('.')[1]
    ?.replaceAll('-', '+')
    .replaceAll('_', '/');
  if (!claims) return false;
  const decoded: unknown = JSON.parse(atob(claims));
  return (
    !!decoded &&
    typeof decoded === 'object' &&
    'userId' in decoded &&
    typeof decoded.userId === 'number' &&
    Number.isSafeInteger(decoded.userId) &&
    String(decoded.userId) === line.accountId
  );
};

const matchesAuthority = (scope: KrLine, authority: KrReadAuthority): boolean =>
  !!authority.registryRevision &&
  Date.now() < authority.until &&
  sameKrReadbackLine(scope, authority.scope) &&
  scope.profileId === authority.scope.profileId &&
  scope.generation === authority.scope.generation;

interface KrReadAccess {
  readonly provider: OperationSyncCapable;
  readonly authority: KrReadAuthority;
  readonly isCurrent: () => boolean;
  readonly decrypt: (page: SyncOperation[]) => Promise<SyncOperation[]>;
}

@Injectable({ providedIn: 'root' })
export class AssistantKrAuthenticatedReadService {
  private readonly _providers = inject(SyncProviderManager);
  private readonly _wrapped = inject(WrappedProviderService);
  private readonly _crypto = inject(OperationEncryptionService);
  private readonly _capture = inject(OperationCaptureService);
  private readonly _hydration = inject(HydrationStateService);
  private readonly _initialData = inject(DataInitStateService).isAllDataLoadedInitially$;
  private readonly _ready = toSignal(this._initialData, { initialValue: false });
  private readonly _client = inject(ClientIdService);
  private readonly _entities = inject(Store).select(selectPluginUserDataFeatureState);
  private readonly _stockChanges = this._entities.pipe(
    map(
      (items: PluginUserDataState | undefined) =>
        items?.filter(({ id }) => isKrStockId(id)) ?? [],
    ),
    distinctUntilChanged(sameStock),
    shareReplay({ bufferSize: 1, refCount: true }),
  );
  private readonly _stock = toSignal(this._stockChanges, { initialValue: [] });

  connectCapture(port: KrCapturePreload): void {
    connectKrCapture(port, {
      watch: (wake, invalidate, reset) => {
        let active = this._providers.getActiveProvider();
        const cursorChanged = (): void => {
          invalidate(true);
        };
        let stopCursor = active && watchSuperSyncCursor(active, cursorChanged);
        const refreshCursor = (): void => {
          const provider = this._providers.getActiveProvider();
          if (provider === active) return;
          stopCursor?.();
          active = provider;
          stopCursor = active && watchSuperSyncCursor(active, cursorChanged);
        };
        merge(this._providers.epochChanges$, this._client.cacheCleared$).subscribe(() => {
          refreshCursor();
          reset();
        });
        combineLatest([
          this._initialData,
          this._hydration.isInSyncWindow$,
          this._providers.isProviderReady$,
          this._providers.syncStatus$.pipe(distinctUntilChanged()),
        ]).subscribe(([ready, hydrating, providerReady, status]) => {
          refreshCursor();
          if (ready && !hydrating && providerReady && status !== 'SYNCING') wake();
          else invalidate();
        });
      },
      ready: () => this._stockReady() && !this._capture.hasUnrecoveredPersistFailure(),
      client: () => this._client.loadCommittedClientId(),
      read: (scope, isCurrent, authority, page) =>
        this._read(scope, isCurrent, authority, undefined, page),
      confirm: async (scope, head, isLive, authority) => {
        try {
          const active = this._providers.getActiveProvider();
          const access = await this._access(scope, isLive, authority);
          if (
            !active ||
            !access ||
            (await access.provider.getLastServerSeq()) !== head.serverSeq
          )
            return false;
          const pinned = pinSuperSyncCursor(active, head.serverSeq);
          return (
            !!pinned &&
            access.isCurrent() &&
            (await hasExactKrHead(access.provider, head)) &&
            pinned() &&
            access.isCurrent()
          );
        } catch {
          return false;
        }
      },
    });
  }

  watchDisplaySource(invalidate: () => void): { isCurrent(): boolean; close(): void } {
    let current = true;
    const stock = this._stock();
    const epoch = this._providers.syncEpoch;
    const configEpoch = this._providers.configEpoch;
    const revoke = (): false => {
      if (current) {
        current = false;
        invalidate();
      }
      return false;
    };
    const isCurrent = (): boolean =>
      current &&
      ((stock === this._stock() &&
        epoch === this._providers.syncEpoch &&
        configEpoch === this._providers.configEpoch &&
        this._stockReady() &&
        !this._capture.hasUnrecoveredPersistFailure()) ||
        revoke());
    const targets = this._entities.pipe(
      map((items) => items.filter(({ id }) => id.startsWith('sp-telos:kr:'))),
      distinctUntilChanged(sameStock),
    );
    const changes = merge(
      targets.pipe(skip(1)),
      this._stockChanges.pipe(skip(1)),
      this._hydration.isInSyncWindow$.pipe(skip(1)),
      this._providers.isProviderReady$.pipe(skip(1)),
      this._providers.epochChanges$,
      this._client.cacheCleared$,
    ).subscribe(() => revoke());
    const provider = this._providers.getActiveProvider();
    const stopCursor = provider && watchSuperSyncCursor(provider, revoke);
    const timer = setInterval(isCurrent, 250);
    return {
      isCurrent,
      close: () => {
        current = false;
        clearInterval(timer);
        changes.unsubscribe();
        stopCursor?.();
      },
    };
  }

  async bind(line: KrLine): Promise<(() => boolean) | undefined> {
    const active = this._providers.getActiveProvider();
    const epoch = this._providers.syncEpoch;
    const configEpoch = this._providers.configEpoch;
    const isCurrent = (): boolean =>
      active === this._providers.getActiveProvider() &&
      epoch === this._providers.syncEpoch &&
      configEpoch === this._providers.configEpoch;
    if (active?.id !== SyncProviderId.SuperSync) return undefined;
    try {
      const config = await this._providers.getProviderConfig(SyncProviderId.SuperSync);
      return isCurrent() && matchesScope(line, config) ? isCurrent : undefined;
    } catch {
      return undefined;
    }
  }

  /** Trusted C1 entry. Telos receives protected values and positions only. */
  observe(
    scope: KrLine,
    isLive: () => boolean,
    authorityPort: KrReadAuthorityPort,
  ): Promise<KrHostObservation | undefined> {
    return this._read(scope, isLive, authorityPort);
  }

  /** Authenticate position 1 before writing an offered or decision record. */
  async admit(
    scope: KrLine,
    isLive: () => boolean,
    authorityPort: KrReadAuthorityPort,
    pairingDeadline?: number,
  ): Promise<(() => boolean) | undefined> {
    try {
      const capture = await this._access(scope, isLive, authorityPort, pairingDeadline);
      if (!capture) return undefined;
      const { provider, authority, decrypt, isCurrent } = capture;
      return (await readKrGenesis(provider, scope, authority.initial, decrypt, isCurrent))
        ? isCurrent
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** Host-internal own-link verification uses the same authenticated pages and fence. */
  async readOwn(
    scope: KrLine,
    isLive: () => boolean,
    checkPage: KrOwnPageCheck,
    authorityPort: KrReadAuthorityPort,
  ): Promise<
    | {
        readonly head: number;
        isCurrent(): boolean;
        refreshHead(): Promise<boolean>;
      }
    | undefined
  > {
    const observation = await this._read(scope, isLive, authorityPort, checkPage);
    if (!observation?.isCurrent()) return undefined;
    return {
      head: observation.readback.head,
      isCurrent: observation.isCurrent,
      refreshHead: observation.refreshHead,
    };
  }

  private async _read(
    scope: KrLine,
    isLive: () => boolean,
    authorityPort: KrReadAuthorityPort,
    checkOwnPage?: KrOwnPageCheck,
    capturePage?: KrCapturePage,
  ): Promise<KrHostObservation | undefined> {
    const active = this._providers.getActiveProvider();
    const stock = this._stock();
    try {
      const capture = await this._access(
        scope,
        () => isLive() && stock === this._stock(),
        authorityPort,
      );
      if (!active || !capture) return undefined;
      const { provider, authority, decrypt, isCurrent: isBound } = capture;
      const applied = await provider.getLastServerSeq();
      const cursorIsCurrent = pinSuperSyncCursor(active, applied);
      if (!cursorIsCurrent || !isBound()) return undefined;
      let revoked = false;
      const isCurrent = (): boolean => {
        if (revoked) return false;
        try {
          revoked = !isBound() || !cursorIsCurrent();
        } catch {
          revoked = true;
        }
        return !revoked;
      };
      const line = krReadbackLine(scope);
      const readback = await readAuthenticatedKrHistory(
        provider,
        {
          line,
          applied,
          initial: authority.initial,
          isCurrent,
          decrypt,
        },
        checkOwnPage,
        capturePage,
      );
      if (!readback || !isCurrent()) return undefined;
      const current = await readKrStockValues(stock);
      const expected = capturePage && readback.operations.at(-1);
      const refreshHead = async (): Promise<boolean> => {
        if (!isCurrent()) return false;
        try {
          if (
            await (expected
              ? hasExactKrHead(provider, expected)
              : hasSameKrHead(provider, applied))
          )
            return isCurrent();
        } catch {
          // A failed observation ends this lifetime.
        }
        revoked = true;
        return false;
      };
      if (!(await refreshHead())) return undefined;
      return {
        line,
        registryRevision: authority.registryRevision,
        initial: authority.initial.anchor,
        current,
        readback,
        isCurrent,
        refreshHead,
      };
    } catch {
      return undefined;
    }
  }

  private async _access(
    scope: KrLine,
    isLive: () => boolean,
    authorityPort: KrReadAuthorityPort,
    pairingDeadline?: number,
  ): Promise<KrReadAccess | undefined> {
    const active = this._providers.getActiveProvider();
    const bound = await this.bind(scope);
    if (!active || !bound || active !== this._providers.getActiveProvider())
      return undefined;
    const authority = await authorityPort.open(scope);
    if (!authority || !matchesAuthority(scope, authority)) return undefined;
    if (pairingDeadline !== undefined && !this._stockReady()) {
      if (!isLive() || this._capture.hasUnrecoveredPersistFailure()) return undefined;
      // Wait for this read's first stable stock state before arming its one-way fence.
      await firstValueFrom(
        combineLatest([this._initialData, this._hydration.isInSyncWindow$]).pipe(
          filter(([ready, syncing]) => ready && !syncing),
          timeout({ first: Math.max(1, pairingDeadline - Date.now()) }),
        ),
      );
    }
    let revoked = false;
    const isCurrent = (): boolean => {
      revoked ||=
        !isLive() ||
        !this._stockReady() ||
        this._capture.hasUnrecoveredPersistFailure() ||
        !bound() ||
        Date.now() >= authority.until ||
        !authority.isCurrent();
      return !revoked;
    };
    if (!isCurrent()) return undefined;
    const config = await this._providers.getProviderConfig(SyncProviderId.SuperSync);
    const provider = await this._wrapped.getOperationSyncCapable(active, {
      fenceEpoch: this._providers.syncEpoch,
    });
    if (provider?.providerMode !== 'superSyncOps' || !isCurrent() || !config)
      return undefined;
    const key = await provider.getEncryptKey?.();
    if (!key || key !== config.encryptKey || !isCurrent()) return undefined;
    return {
      provider,
      authority,
      isCurrent,
      decrypt: (page) => this._crypto.decryptOperations(page, key),
    };
  }

  private _stockReady(): boolean {
    return this._ready() && !this._hydration.isInSyncWindow();
  }
}
