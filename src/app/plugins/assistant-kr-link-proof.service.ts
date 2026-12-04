import { inject, Injectable } from '@angular/core';
import { deepEqual } from '@sp/sync-core';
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
import { SyncProviderId } from '../op-log/sync-providers/provider.const';
import { SyncProviderManager } from '../op-log/sync-providers/provider-manager.service';
import type { SuperSyncPrivateCfg } from '../op-log/sync-providers/super-sync/super-sync';
import {
  exactRemoteLinks,
  invalidatesLocalLinks,
  matchesOwnEntry,
} from './assistant-kr-exact-links';
import type { KrLinkValue, KrOwnLink } from './assistant-kr-exact-links';
import { AssistantKrAuthenticatedReadService } from './assistant-kr-authenticated-read.service';
import type { KrReadAuthorityPort } from './assistant-kr-readback-ports';
import { ReceiptStore, sha256 } from './save-confirmation/receipt-store';
import type { Receipt } from './save-confirmation/receipt-store';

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
  private readonly _reader = inject(AssistantKrAuthenticatedReadService);

  bind(line: KrLine): Promise<(() => boolean) | undefined> {
    return this._reader.bind(line);
  }

  async read(
    line: KrLine,
    values: readonly KrLinkValue[],
    isLive: () => boolean,
    authority: KrReadAuthorityPort,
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
      if (!config || !isBound()) return undefined;
      const expected = exactRemoteLinks(links);
      const history = await this._reader.readOwn(line, isBound, expected, authority);
      if (!history || !expected.complete() || !history.isCurrent()) return undefined;
      let invalidated = false;
      const isCurrent = (): boolean => !invalidated && history.isCurrent();
      const refreshHead = async (): Promise<boolean> =>
        isCurrent() && (await history.refreshHead());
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
        head: history.head,
        isCurrent,
        refreshHead,
        prepareLocalCheck,
      };
    } catch {
      return undefined;
    }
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
