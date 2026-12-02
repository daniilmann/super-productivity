import { inject, Injectable, InjectionToken } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import { distinctUntilChanged, map } from 'rxjs';
import { SUPER_SYNC_DEFAULT_BASE_URL } from '@sp/sync-providers/super-sync';
import type { KrLine } from '../../../electron/assistant-exchange/kr-host-protocol';
import { DataInitStateService } from '../core/data-init/data-init-state.service';
import { HydrationStateService } from '../op-log/apply/hydration-state.service';
import { OperationCaptureService } from '../op-log/capture/operation-capture.service';
import { SyncProviderId } from '../op-log/sync-providers/provider.const';
import { SyncProviderManager } from '../op-log/sync-providers/provider-manager.service';
import { pinSuperSyncCursor } from '../op-log/sync-providers/super-sync/assistant-cursor-observation';
import type { SuperSyncPrivateCfg } from '../op-log/sync-providers/super-sync/super-sync';
import { WrappedProviderService } from '../op-log/sync-providers/wrapped-provider.service';
import { OperationEncryptionService } from '../op-log/sync/operation-encryption.service';
import {
  hasSameKrHead,
  readAuthenticatedKrHistory,
} from './assistant-kr-authenticated-reader';
import type { KrOwnPageCheck } from './assistant-kr-authenticated-reader';
import type { PluginUserDataState } from './plugin-persistence.model';
import { krReadbackLine, sameKrReadbackLine } from './assistant-kr-readback-format';
import type {
  KrHostObservation,
  KrReadAuthorityPort,
  KrReadAuthority,
} from './assistant-kr-readback-ports';
import { isKrStockId, readKrStockValues } from './assistant-kr-stock-read';
import { selectPluginUserDataFeatureState } from './store/plugin-user-data.reducer';

export const KR_READ_AUTHORITY = new InjectionToken<KrReadAuthorityPort>(
  'Trusted KR read authority',
);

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

const matchesAuthority = (
  scope: KrLine,
  authority: KrReadAuthority | undefined,
  ownWithoutPort: boolean,
): boolean => {
  if (!authority) return ownWithoutPort;
  return (
    !!authority.registryRevision &&
    Number.isFinite(authority.until) &&
    sameKrReadbackLine(scope, authority.scope) &&
    scope.profileId === authority.scope.profileId &&
    scope.generation === authority.scope.generation
  );
};

@Injectable({ providedIn: 'root' })
export class AssistantKrAuthenticatedReadService {
  private readonly _authority = inject(KR_READ_AUTHORITY, { optional: true });
  private readonly _providers = inject(SyncProviderManager);
  private readonly _wrapped = inject(WrappedProviderService);
  private readonly _crypto = inject(OperationEncryptionService);
  private readonly _capture = inject(OperationCaptureService);
  private readonly _hydration = inject(HydrationStateService);
  private readonly _ready = toSignal(
    inject(DataInitStateService).isAllDataLoadedInitially$,
    {
      initialValue: false,
    },
  );
  private readonly _stock = toSignal(
    inject(Store)
      .select(selectPluginUserDataFeatureState)
      .pipe(
        map(
          (items: PluginUserDataState | undefined) =>
            items?.filter(({ id }) => isKrStockId(id)) ?? [],
        ),
        distinctUntilChanged(
          (previous, current) =>
            previous.length === current.length &&
            current.every((entry, index) => entry === previous[index]),
        ),
      ),
    { initialValue: [] },
  );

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
  observe(scope: KrLine, isLive: () => boolean): Promise<KrHostObservation | undefined> {
    return this._read(scope, isLive);
  }

  /** Host-internal own-link verification uses the same authenticated pages and fence. */
  async readOwn(
    scope: KrLine,
    isLive: () => boolean,
    checkPage: KrOwnPageCheck,
  ): Promise<
    | {
        readonly head: number;
        isCurrent(): boolean;
        refreshHead(): Promise<boolean>;
      }
    | undefined
  > {
    const observation = await this._read(scope, isLive, checkPage);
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
    checkOwnPage?: KrOwnPageCheck,
  ): Promise<KrHostObservation | undefined> {
    const active = this._providers.getActiveProvider();
    const stock = this._stock();
    const isReady = (): boolean =>
      this._ready() &&
      !this._hydration.isInSyncWindow() &&
      !this._capture.hasUnrecoveredPersistFailure();
    try {
      if (!isLive() || !isReady()) return undefined;
      const bound = await this.bind(scope);
      if (!active || !bound || active !== this._providers.getActiveProvider())
        return undefined;
      const authority = await this._authority?.open(scope);
      if (!matchesAuthority(scope, authority, !this._authority && !!checkOwnPage))
        return undefined;
      const isBound = (): boolean =>
        isLive() &&
        isReady() &&
        stock === this._stock() &&
        bound() &&
        (!authority || (Date.now() < authority.until && authority.isCurrent()));
      if (!isBound()) return undefined;
      const config = await this._providers.getProviderConfig(SyncProviderId.SuperSync);
      const provider = await this._wrapped.getOperationSyncCapable(active, {
        fenceEpoch: this._providers.syncEpoch,
      });
      if (provider?.providerMode !== 'superSyncOps' || !isBound() || !config)
        return undefined;
      const key = await provider.getEncryptKey?.();
      if (!key || key !== config.encryptKey || !isBound()) return undefined;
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
          initial: authority?.initial,
          isCurrent,
          decrypt: (page) => this._crypto.decryptOperations(page, key),
        },
        checkOwnPage,
      );
      if (!readback || !isCurrent()) return undefined;
      const current = await readKrStockValues(stock);
      const refreshHead = async (): Promise<boolean> => {
        if (!isCurrent()) return false;
        try {
          if (await hasSameKrHead(provider, applied)) return isCurrent();
        } catch {
          // A failed observation ends this lifetime.
        }
        revoked = true;
        return false;
      };
      if (!(await refreshHead())) return undefined;
      return {
        line,
        registryRevision: authority?.registryRevision ?? '',
        initial: authority?.initial?.anchor,
        current,
        readback,
        isCurrent,
        refreshHead,
      };
    } catch {
      return undefined;
    }
  }
}
