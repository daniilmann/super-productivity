import { inject, Injectable } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import type { KrRecord } from '../../../electron/assistant-exchange/kr-document';
import type {
  KrAppend,
  KrDecisionExpectation,
  KrDecisionResult,
  KrLine,
  KrTarget,
} from '../../../electron/assistant-exchange/kr-host-protocol';
import { DataInitStateService } from '../core/data-init/data-init-state.service';
import { ClientIdService } from '../core/util/client-id.service';
import { HydrationStateService } from '../op-log/apply/hydration-state.service';
import { OperationCaptureService } from '../op-log/capture/operation-capture.service';
import { reserveKrDecisionOperationId } from '../op-log/persistence/assistant-journal-operations';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { ImmediateUploadService } from '../op-log/sync/immediate-upload.service';
import { OperationWriteFlushService } from '../op-log/sync/operation-write-flush.service';
import { AssistantKrAuthenticatedReadService } from './assistant-kr-authenticated-read.service';
import { hasExactWrapper } from './assistant-kr-exact-links';
import {
  prepareKrDecisionExpectation,
  prepareKrJournalAppend,
  readExactKrProjection,
} from './assistant-kr-journal-projection';
import type { KrReadAuthorityPort } from './assistant-kr-readback-ports';
import { PluginUserPersistenceService } from './plugin-user-persistence.service';
import { upsertPluginUserData } from './store/plugin.actions';
import { selectPluginUserDataFeatureState } from './store/plugin-user-data.reducer';

const PREFIX = 'sp-telos:';

@Injectable({ providedIn: 'root' })
export class AssistantKrJournalHostService {
  private readonly _store = inject(Store);
  private readonly _write = inject(OperationWriteFlushService);
  private readonly _ordinary = inject(PluginUserPersistenceService);
  private readonly _reader = inject(AssistantKrAuthenticatedReadService);
  private readonly _capture = inject(OperationCaptureService);
  private readonly _hydration = inject(HydrationStateService);
  private readonly _upload = inject(ImmediateUploadService);
  private readonly _opLog = inject(OperationLogStoreService);
  private readonly _client = inject(ClientIdService);
  private readonly _entities = this._store.selectSignal(selectPluginUserDataFeatureState);
  private readonly _ready = toSignal(
    inject(DataInitStateService).isAllDataLoadedInitially$,
    {
      initialValue: false,
    },
  );

  canRead(): boolean {
    return (
      this._ready() &&
      !this._hydration.isInSyncWindow() &&
      !this._capture.hasUnrecoveredPersistFailure()
    );
  }

  raw(key: string): string | undefined {
    return this._entities().find(({ id }) => id === PREFIX + key)?.data;
  }

  matches(exact: ReadonlyMap<string, string | undefined>): boolean {
    return (
      this.canRead() &&
      Array.from(exact).every(
        ([key, raw]) =>
          !this._ordinary.hasPendingWrite(PREFIX + key) && this.raw(key) === raw,
      )
    );
  }

  async exact(
    target: KrTarget | undefined,
    records: readonly KrRecord[],
  ): Promise<ReadonlyMap<string, string | undefined> | undefined> {
    const exact = await readExactKrProjection(target, records, (key) => this.raw(key));
    return exact && this.matches(exact) ? exact : undefined;
  }

  async append(
    line: KrLine,
    authority: KrReadAuthorityPort,
    { insert, parents, target }: KrAppend,
    canWrite: () => boolean,
    opId?: string,
  ): Promise<boolean> {
    if (!canWrite()) return false;
    const before = this.raw(insert.key);
    const wrapper = await prepareKrJournalAppend({ insert, parents, target }, before);
    if (wrapper === undefined || !canWrite()) return false;
    const exact = await this.exact(target, parents);
    if (!exact) return false;
    const admitted = await this._reader.admit(line, canWrite, authority);
    if (!admitted) return false;
    const expected = new Map(exact).set(insert.key, before);
    const written = await this._write.flushThenRunExclusive(async () => {
      if (opId && before === undefined && (await this._opLog.getOpById(opId)))
        return false;
      // The scope revocation and this check/dispatch run synchronously in the host.
      if (
        !canWrite() ||
        !admitted() ||
        this._capture.getPendingCount() > 0 ||
        !this.matches(expected)
      )
        return false;
      if (before === undefined) {
        const action = upsertPluginUserData({
          pluginUserData: { id: PREFIX + insert.key, data: wrapper },
        });
        if (opId) reserveKrDecisionOperationId(action, opId);
        this._store.dispatch(action);
      }
      return true;
    });
    if (!written) return false;
    await this._write.flushPendingWrites();
    this._upload.trigger();
    return this.canRead() && this.raw(insert.key) === wrapper;
  }

  async appendDecision(
    line: KrLine,
    authority: KrReadAuthorityPort,
    expected: KrDecisionExpectation,
    canWrite: () => boolean,
    isLive: () => boolean,
  ): Promise<KrDecisionResult> {
    try {
      const prepared = prepareKrDecisionExpectation(expected, line.lineId);
      if (
        !prepared ||
        !(await this.append(line, authority, prepared.append, canWrite, prepared.opId))
      )
        return 'unknown';
      return await this.readDecision(line, authority, expected, isLive);
    } catch {
      return 'unknown';
    }
  }

  async readDecision(
    line: KrLine,
    authority: KrReadAuthorityPort,
    expected: KrDecisionExpectation,
    isLive: () => boolean,
  ): Promise<KrDecisionResult> {
    try {
      const prepared = prepareKrDecisionExpectation(expected, line.lineId);
      if (!prepared || !isLive()) return 'unknown';
      const { insert, parents, target } = prepared.append;
      const exact = await this.exact(target, [...parents, insert]);
      if (!exact) return 'unknown';
      const wrapper = exact.get(insert.key);
      if (wrapper === undefined) return 'unknown';
      const admitted = await this._reader.admit(line, isLive, authority);
      const clientId = await this._client.loadCommittedClientId();
      if (!admitted?.() || !clientId) return 'unknown';
      const entry = await this._opLog.getOpById(prepared.opId);
      return entry?.source === 'local' &&
        entry.op.id === prepared.opId &&
        entry.op.clientId === clientId &&
        entry.rejectedAt === undefined &&
        entry.reducerRejectedAt === undefined &&
        hasExactWrapper(entry.op, { entityId: PREFIX + insert.key, wrapper }) &&
        admitted() &&
        this.matches(exact)
        ? prepared.status
        : 'unknown';
    } catch {
      return 'unknown';
    }
  }
}
