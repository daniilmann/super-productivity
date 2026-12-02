import { inject, Injectable } from '@angular/core';
import { deepEqual } from '@sp/sync-core';
import { SUPER_SYNC_DEFAULT_BASE_URL } from '@sp/sync-providers/super-sync';
import type {
  KrExactLink,
  KrLine,
} from '../../../electron/assistant-exchange/kr-host-protocol';
import { ClientIdService } from '../core/util/client-id.service';
import type { AssistantEvidenceGuard } from '../op-log/persistence/assistant-journal';
import { SINGLETON_KEY, STORE_NAMES } from '../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { decodeStoredEntry } from '../op-log/persistence/operation-log-store-rows';
import type { StoredOperationLogEntry } from '../op-log/persistence/operation-log-store-rows';
import type { OperationSyncCapable } from '../op-log/sync-providers/provider.interface';
import { SyncProviderId } from '../op-log/sync-providers/provider.const';
import { SyncProviderManager } from '../op-log/sync-providers/provider-manager.service';
import { pinSuperSyncCursor } from '../op-log/sync-providers/super-sync/assistant-cursor-observation';
import type { SuperSyncPrivateCfg } from '../op-log/sync-providers/super-sync/super-sync';
import { WrappedProviderService } from '../op-log/sync-providers/wrapped-provider.service';
import { OperationEncryptionService } from '../op-log/sync/operation-encryption.service';
import { readContiguousKrOps } from './assistant-kr-contiguous-read';
import {
  exactRemoteLinks,
  invalidatesLocalLinks,
  matchesOwnEntry,
} from './assistant-kr-exact-links';
import type { KrLinkValue, KrOwnLink } from './assistant-kr-exact-links';
import { ReceiptStore, sha256 } from './save-confirmation/receipt-store';
import type { Receipt } from './save-confirmation/receipt-store';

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

export interface KrLinkEvidence {
  readonly clientId: string;
  readonly links: readonly KrExactLink[];
  readonly head: number;
  readonly isCurrent: () => boolean;
  readonly refreshHead: () => Promise<boolean>;
  /** Call with the local write queue drained and OPERATION_LOG held. */
  readonly prepareLocalCheck: () => Promise<AssistantEvidenceGuard | undefined>;
}

@Injectable({ providedIn: 'root' })
export class AssistantKrLinkProofService {
  private readonly _client = inject(ClientIdService);
  private readonly _opLog = inject(OperationLogStoreService);
  private readonly _receipts = inject(ReceiptStore);
  private readonly _providers = inject(SyncProviderManager);
  private readonly _wrapped = inject(WrappedProviderService);
  private readonly _crypto = inject(OperationEncryptionService);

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

  async read(
    line: KrLine,
    values: readonly KrLinkValue[],
    isLive: () => boolean,
  ): Promise<KrLinkEvidence | undefined> {
    const active = this._providers.getActiveProvider();
    const bound = await this.bind(line);
    if (
      !active ||
      !bound ||
      active !== this._providers.getActiveProvider() ||
      !values.length
    )
      return undefined;
    const isBound = (): boolean => isLive() && bound();

    try {
      const clientId = await this._client.loadCommittedClientId();
      if (!clientId) return undefined;
      const entityIds = values.map(({ entityId }) => entityId);
      const receipts = await this._receipts.read(entityIds);
      const links = await this._ownLinks(clientId, values, receipts);
      if (!links || !isBound()) return undefined;
      const config = await this._providers.getProviderConfig(SyncProviderId.SuperSync);
      const provider = await this._wrapped.getOperationSyncCapable(active, {
        fenceEpoch: this._providers.syncEpoch,
      });
      if (provider?.providerMode !== 'superSyncOps' || !isBound() || !config)
        return undefined;
      const key = await provider.getEncryptKey?.();
      if (!key || key !== config.encryptKey || !isBound()) return undefined;

      // Pin the applied cursor before fetching. It is local catch-up evidence;
      // the authenticated pages independently establish the account and cut.
      const applied = await provider.getLastServerSeq();
      const cursorIsCurrent = pinSuperSyncCursor(active, applied);
      if (!cursorIsCurrent || applied <= 0) return undefined;
      let invalidated = false;
      const isCurrent = (): boolean => !invalidated && isBound() && cursorIsCurrent();
      const expected = exactRemoteLinks(
        links,
        (ops) => this._crypto.decryptOperations(ops, key),
        (id) => this._opLog.getOpById(id),
      );
      const head = await readContiguousKrOps(provider, isCurrent, expected.verify);
      if (head !== applied || !expected.complete() || !isCurrent()) return undefined;
      const refreshHead = async (): Promise<boolean> => {
        if (!isCurrent()) return false;
        const ok = await this._sameHead(provider, head).catch(() => false);
        if (!ok) invalidated = true;
        return ok && isCurrent();
      };
      const prepareLocalCheck = async (): Promise<AssistantEvidenceGuard | undefined> => {
        if (!isCurrent()) return undefined;
        try {
          if (await this._receiptsAreCurrent(clientId, links, entityIds, config)) {
            return (tx) => checkLocalRows(tx, clientId, links, isCurrent);
          }
        } catch {
          // Unavailable storage cannot establish applicability.
        }
        invalidated = true;
        return undefined;
      };
      if (!(await refreshHead())) return undefined;
      return {
        clientId,
        links: links.map(({ link }) => link),
        head,
        isCurrent,
        refreshHead,
        prepareLocalCheck,
      };
    } catch {
      return undefined;
    }
  }

  private async _sameHead(
    provider: OperationSyncCapable,
    head: number,
  ): Promise<boolean> {
    const page = await provider.downloadOps(head, undefined, 1);
    return (
      page.latestSeq === head &&
      !page.gapDetected &&
      page.snapshotVectorClock === undefined &&
      !page.hasMore &&
      page.ops.length === 0
    );
  }

  private async _ownLinks(
    clientId: string,
    values: readonly KrLinkValue[],
    receipts: ReadonlyMap<string, Receipt[]>,
  ): Promise<KrOwnLink[] | undefined> {
    const result: KrOwnLink[] = [];
    for (const value of values) {
      const { entityId, wrapper } = value;
      const receipt = receipts.get(entityId)?.find((item) => item.clientId === clientId);
      if (
        !receipt?.opId ||
        receipt.entityId !== entityId ||
        (value.opId !== undefined && value.opId !== receipt.opId) ||
        (value.seq !== undefined && value.seq !== receipt.seq) ||
        !Number.isSafeInteger(receipt.seq) ||
        receipt.seq <= (result.at(-1)?.link.seq ?? 0) ||
        (await sha256(new TextEncoder().encode(wrapper))) !== receipt.encodedSha256
      ) {
        return undefined;
      }
      const entry = await this._opLog.getOpById(receipt.opId);
      const link = { entityId, wrapper, opId: receipt.opId, seq: receipt.seq };
      if (!entry) return undefined;
      const own = { receipt, link, op: entry.op };
      if (!matchesOwnEntry(entry, own)) return undefined;
      result.push(own);
    }
    return result;
  }

  private async _receiptsAreCurrent(
    clientId: string,
    links: readonly KrOwnLink[],
    entityIds: readonly string[],
    config: SuperSyncPrivateCfg,
  ): Promise<boolean> {
    const [current, currentReceipts] = await Promise.all([
      this._providers.getProviderConfig(SyncProviderId.SuperSync),
      this._receipts.read(entityIds),
    ]);
    return (
      current?.accessToken === config.accessToken &&
      current.baseUrl === config.baseUrl &&
      current.encryptKey === config.encryptKey &&
      current.isEncryptionEnabled === true &&
      links.every(({ link, receipt }) =>
        deepEqual(
          currentReceipts.get(link.entityId)?.find((item) => item.clientId === clientId),
          receipt,
        ),
      )
    );
  }
}

const checkLocalRows = async (
  tx: Parameters<AssistantEvidenceGuard>[0],
  clientId: string,
  links: readonly KrOwnLink[],
  isCurrent: () => boolean,
): Promise<boolean> => {
  const [committedClient, rows] = await Promise.all([
    tx.get<string>(STORE_NAMES.CLIENT_ID, SINGLETON_KEY),
    tx.getAll<StoredOperationLogEntry>(STORE_NAMES.OPS, { lower: links[0].link.seq }),
  ]);
  if (!isCurrent() || committedClient !== clientId) return false;

  // A contradictory receipt is minted only from a durable row at a newer seq.
  // Inspect the suffix here, in the same transaction as the journal decision.
  const entries = rows.map(decodeStoredEntry);
  const bySeq = new Map(entries.map((entry) => [entry.seq, entry]));
  return (
    !entries.some((entry) => invalidatesLocalLinks(entry, links)) &&
    links.every((own) => {
      const entry = bySeq.get(own.link.seq);
      return matchesOwnEntry(entry, own) && deepEqual(entry.op, own.op);
    })
  );
};
