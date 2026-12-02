import { inject, Injectable } from '@angular/core';
import { extractEntityFromPayload } from '@sp/sync-core';
import { SUPER_SYNC_DEFAULT_BASE_URL } from '@sp/sync-providers/super-sync';
import type {
  KrExactLink,
  KrLine,
} from '../../../electron/assistant-exchange/kr-host-protocol';
import { ClientIdService } from '../core/util/client-id.service';
import {
  DOWNLOAD_PAGE_SIZE,
  MAX_DOWNLOAD_ITERATIONS,
} from '../op-log/core/operation-log.const';
import { ActionType, OpType } from '../op-log/core/operation.types';
import type { Operation } from '../op-log/core/operation.types';
import type { OperationSyncCapable } from '../op-log/sync-providers/provider.interface';
import { syncOpToOperation } from '../op-log/sync/operation-sync.util';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { SyncProviderId } from '../op-log/sync-providers/provider.const';
import { SyncProviderManager } from '../op-log/sync-providers/provider-manager.service';
import { WrappedProviderService } from '../op-log/sync-providers/wrapped-provider.service';
import { OperationEncryptionService } from '../op-log/sync/operation-encryption.service';
import { ReceiptStore, sha256 } from './save-confirmation/receipt-store';

const matchesScope = (line: KrLine, baseUrl: string, accessToken: string): boolean => {
  if (new URL(baseUrl).href !== line.httpsOrigin + '/' || accessToken.length > 8192) {
    return false;
  }
  const claims = accessToken.split('.')[1]?.replaceAll('-', '+').replaceAll('_', '/');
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

interface LinkValues {
  offered: { entityId: string; wrapper: string };
  decision: { entityId: string; wrapper: string };
}

const matchesOp = (op: Operation, link: KrExactLink, clientId: string): boolean => {
  const value = extractEntityFromPayload(op.payload, 'pluginUserData');
  return (
    op.id === link.opId &&
    op.clientId === clientId &&
    op.entityId === link.entityId &&
    op.actionType === ActionType.PLUGIN_UPSERT_USER_DATA &&
    op.opType === OpType.Update &&
    op.entityType === 'PLUGIN_USER_DATA' &&
    value?.['id'] === link.entityId &&
    value['data'] === link.wrapper
  );
};

export interface KrLinkEvidence {
  readonly clientId: string;
  readonly offered: KrExactLink;
  readonly decision: KrExactLink;
  isCurrent(): boolean;
}

/** Reads the originating client's receipts and the authenticated exact journal links. */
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
    const config = await this._providers.getProviderConfig(SyncProviderId.SuperSync);
    return config?.isEncryptionEnabled &&
      isCurrent() &&
      matchesScope(
        line,
        config.baseUrl || SUPER_SYNC_DEFAULT_BASE_URL,
        config.accessToken,
      )
      ? isCurrent
      : undefined;
  }

  async read(
    line: KrLine,
    values: LinkValues,
    isLive: () => boolean,
  ): Promise<KrLinkEvidence | undefined> {
    const bound = await this.bind(line);
    if (!bound) return undefined;
    const active = this._providers.getActiveProvider();
    const epoch = this._providers.syncEpoch;
    const isCurrent = (): boolean => isLive() && bound();
    const clientId = await this._client.loadCommittedClientId();
    if (!clientId) return undefined;
    const receipts = await this._receipts.read([
      values.offered.entityId,
      values.decision.entityId,
    ]);
    const exactLink = async ({
      entityId,
      wrapper,
    }: LinkValues['offered']): Promise<KrExactLink | undefined> => {
      const receipt = receipts.get(entityId)?.find((item) => item.clientId === clientId);
      if (
        !receipt?.opId ||
        (await sha256(new TextEncoder().encode(wrapper))) !== receipt.encodedSha256
      ) {
        return undefined;
      }
      const entry = await this._opLog.getOpById(receipt.opId);
      const link = { entityId, wrapper, opId: receipt.opId, seq: receipt.seq };
      return entry?.source === 'local' &&
        entry.seq === receipt.seq &&
        entry.rejectedAt === undefined &&
        entry.reducerRejectedAt === undefined &&
        entry.syncedAt !== undefined &&
        matchesOp(entry.op, link, clientId)
        ? link
        : undefined;
    };
    const [offered, decision] = await Promise.all([
      exactLink(values.offered),
      exactLink(values.decision),
    ]);
    if (!offered || !decision || !isCurrent()) return undefined;

    const config = await this._providers.getProviderConfig(SyncProviderId.SuperSync);
    const provider = await this._wrapped.getOperationSyncCapable(active, {
      fenceEpoch: epoch,
    });
    if (
      !provider ||
      provider.providerMode !== 'superSyncOps' ||
      !isCurrent() ||
      !config?.isEncryptionEnabled ||
      !matchesScope(
        line,
        config.baseUrl || SUPER_SYNC_DEFAULT_BASE_URL,
        config.accessToken,
      )
    ) {
      return undefined;
    }
    const key = await provider.getEncryptKey?.();
    if (!key || !isCurrent()) return undefined;

    if (
      !(await this._readExactLinks(
        provider,
        key,
        clientId,
        [offered, decision],
        isCurrent,
      ))
    )
      return undefined;
    // The successful authenticated request and unchanged provider config bind
    // the JWT account claim; decoding the claim alone gives no authority.
    const current = await this._providers.getProviderConfig(SyncProviderId.SuperSync);
    return isCurrent() && current?.accessToken === config.accessToken
      ? { clientId, offered, decision, isCurrent }
      : undefined;
  }

  private async _readExactLinks(
    provider: OperationSyncCapable,
    key: string,
    clientId: string,
    links: readonly KrExactLink[],
    isCurrent: () => boolean,
  ): Promise<boolean> {
    const expected = new Map(links.map((link) => [link.opId, link]));
    const verified = new Set<string>();
    let cursor = 0;
    for (let page = 0; page < MAX_DOWNLOAD_ITERATIONS && isCurrent(); page++) {
      const result = await provider.downloadOps(cursor, undefined, DOWNLOAD_PAGE_SIZE);
      // A pruned gap needs the full verified snapshot path.
      if (result.gapDetected || !isCurrent()) return false;
      const matches = result.ops.map(({ op }) => op).filter(({ id }) => expected.has(id));
      if (matches.some((op) => !op.isPayloadEncrypted)) return false;
      const decoded = await this._crypto.decryptOperations(matches, key);
      for (const op of decoded) {
        const link = expected.get(op.id);
        if (!link || !matchesOp(syncOpToOperation(op), link, clientId)) return false;
        verified.add(op.id);
      }
      if (!result.hasMore || verified.size === expected.size) {
        return (
          verified.size === expected.size &&
          (await provider.getLastServerSeq()) === result.latestSeq
        );
      }
      const next = result.ops.at(-1)?.serverSeq;
      if (next === undefined || next <= cursor) return false;
      cursor = next;
    }
    return false;
  }
}
