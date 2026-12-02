import { inject, Injectable } from '@angular/core';
import { Store } from '@ngrx/store';
import { selectPluginUserDataFeatureState } from './store/plugin-user-data.reducer';
import { PluginUserPersistenceService } from './plugin-user-persistence.service';
import { deepEqual } from '@sp/sync-core';
import type {
  KrHostStatus,
  KrLine,
} from '../../../electron/assistant-exchange/kr-host-protocol';
import { unknownAssistantAttempt } from '../op-log/persistence/assistant-journal.types';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { OperationWriteFlushService } from '../op-log/sync/operation-write-flush.service';
import { AssistantCommitHostService } from './assistant-commit-host.service';
import { decodeExact, isKrKey, WIPE } from './assistant-kr-journal-projection';
import { AssistantKrLinkProofService } from './assistant-kr-link-proof.service';
import type { KrReadAuthorityPort } from './assistant-kr-readback-ports';
import { sha256 } from './save-confirmation/receipt-store';

const PREFIX = 'sp-telos:';

const readFactTarget = (bytes: string, attemptId: string): string | undefined => {
  const fact: unknown = JSON.parse(bytes);
  if (
    !fact ||
    typeof fact !== 'object' ||
    !('kind' in fact) ||
    fact.kind !== 'assistant-kr-value' ||
    !('v' in fact) ||
    fact.v !== 2 ||
    !('ver' in fact) ||
    fact.ver !== attemptId ||
    !('krKey' in fact) ||
    typeof fact.krKey !== 'string' ||
    !isKrKey(fact.krKey)
  ) {
    return undefined;
  }
  return fact.krKey;
};

const isCurrentKr = (bytes: string): boolean => {
  const value: unknown = JSON.parse(bytes);
  return (
    !!value &&
    typeof value === 'object' &&
    'kind' in value &&
    value.kind === 'kr' &&
    !('deleted' in value)
  );
};

@Injectable({ providedIn: 'root' })
export class AssistantKrReadbackService {
  private readonly _commits = inject(AssistantCommitHostService);
  private readonly _opLog = inject(OperationLogStoreService);
  private readonly _proof = inject(AssistantKrLinkProofService);
  private readonly _write = inject(OperationWriteFlushService);

  private readonly _entities = inject(Store).selectSignal(
    selectPluginUserDataFeatureState,
  );
  private readonly _ordinary = inject(PluginUserPersistenceService);

  async confirmDisplay(
    attemptId: string,
    line: KrLine,
    isLive: () => boolean,
    authority: KrReadAuthorityPort,
  ): Promise<KrHostStatus['confirmation']> {
    if (!isLive()) return undefined;
    const raw = (key: string): string | undefined =>
      this._entities().find(({ id }) => id === PREFIX + key)?.data;
    const result = await this._confirmOwn(
      attemptId,
      line,
      isLive,
      (exact) =>
        isLive() &&
        [...exact].every(
          ([key, wrapper]) =>
            raw(key) === wrapper && !this._ordinary.hasPendingWrite(PREFIX + key),
        ),
      raw,
      authority,
    );
    return isLive() ? result?.confirmation : undefined;
  }

  async status(
    attemptId: string,
    line: KrLine,
    isLive: () => boolean,
    matches: (exact: ReadonlyMap<string, string | undefined>) => boolean,
    rawByKey: (key: string) => string | undefined,
    authority: KrReadAuthorityPort,
    publish?: (value: KrHostStatus) => void,
  ): Promise<KrHostStatus> {
    try {
      const confirmed = await this._confirmOwn(
        attemptId,
        line,
        isLive,
        matches,
        rawByKey,
        authority,
        publish,
      );
      if (confirmed && isLive()) return confirmed;
    } catch {
      // Failure to obtain readback leaves the local outcome available by its original ID.
    }
    const local = await this._commits.status(attemptId, line);
    return isLive() ? local : unknownAssistantAttempt(attemptId);
  }

  private async _confirmOwn(
    attemptId: string,
    line: KrLine,
    isLive: () => boolean,
    matches: (exact: ReadonlyMap<string, string | undefined>) => boolean,
    rawByKey: (key: string) => string | undefined,
    authority: KrReadAuthorityPort,
    publish?: (value: KrHostStatus) => void,
  ): Promise<KrHostStatus | undefined> {
    const journal = await this._opLog.assistantJournal();
    const committed = await journal.readCommitted(attemptId, line);
    if (!committed || !isLive()) return undefined;
    const { plan, result } = committed;
    if (plan.accountId !== line.accountId || plan.httpsOrigin !== line.httpsOrigin)
      return undefined;
    const refs = [plan.offered, plan.decision, result.fact, result.outcome];
    const exact = new Map([[WIPE, rawByKey(WIPE)]]);
    const links = refs.flatMap((ref) => {
      if (!ref.entityId.startsWith(PREFIX)) return [];
      const key = ref.entityId.slice(PREFIX.length);
      const wrapper = rawByKey(key);
      exact.set(key, wrapper);
      return wrapper === undefined ? [] : [{ ...ref, wrapper }];
    });
    const fact = links.at(2);
    if (links.length !== refs.length || !fact || !matches(exact)) return undefined;
    const factBytes = await decodeExact(fact.wrapper);
    const krKey = readFactTarget(factBytes, attemptId);
    if (!krKey) return undefined;
    const krWrapper = rawByKey(krKey);
    if (krWrapper === undefined || !isCurrentKr(await decodeExact(krWrapper)))
      return undefined;
    exact.set(krKey, krWrapper);
    if (!isLive() || !matches(exact)) return undefined;
    const evidence = await this._proof.read(line, links, isLive, authority);
    if (!evidence || evidence.clientId !== plan.clientId) return undefined;
    const valueSha256 = await sha256(new TextEncoder().encode(factBytes));
    if (!matches(exact) || !(await evidence.refreshHead())) return undefined;

    return this._write.flushThenRunExclusive(async () => {
      const guard = await evidence.prepareLocalCheck();
      if (!guard) return undefined;
      const current = await journal.readCommitted(attemptId, line, guard);
      if (!deepEqual(current, committed) || !evidence.isCurrent() || !matches(exact))
        return undefined;
      const confirmed: KrHostStatus = {
        ...result,
        confirmation: { state: 'saved', serverSeq: evidence.head, valueSha256 },
      };
      publish?.(confirmed);
      return confirmed;
    });
  }
}
