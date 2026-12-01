import { inject, Injectable } from '@angular/core';
import { Store } from '@ngrx/store';
import { extractEntityFromPayload } from '@sp/sync-core';
import type { JournalCommittedValueV1 } from '../../../packages/plugin-api/src/journal-profile';
import { HydrationStateService } from '../op-log/apply/hydration-state.service';
import { getDeferredActions } from '../op-log/capture/operation-capture.meta-reducer';
import { OperationCaptureService } from '../op-log/capture/operation-capture.service';
import { LOCK_NAMES } from '../op-log/core/operation-log.const';
import {
  ActionType,
  isFullStateOpType,
  OperationLogEntry,
  OpType,
} from '../op-log/core/operation.types';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { TabSeqFrontierService } from '../op-log/persistence/tab-seq-frontier.service';
import { LockService } from '../op-log/sync/lock.service';
import {
  JournalAppendAddress,
  JournalAppendIdentity,
  JournalAppendTracker,
} from './journal-append-tracker';
import {
  isJournalKey,
  JOURNAL_PLUGIN_ID,
  parseJournalValue,
  readJournalWipeVersion,
} from './journal-profile-value';
import { upsertPluginUserData } from './store/plugin.actions';
import { selectPluginUserDataFeatureState } from './store/plugin-user-data.reducer';
import { decodePersistedGzipBytes, SENTINEL } from './util/plugin-data-codec';
import { composeId } from './util/plugin-persistence-key.util';

export const JOURNAL_WIPE_ID = composeId(JOURNAL_PLUGIN_ID, 'meta:wipe');
const UNREAD = { state: 'unread' } as const;
const ABSENT = { state: 'absent' } as const;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const decode = async (value: string): Promise<string> =>
  value.startsWith(SENTINEL) ? utf8.decode(await decodePersistedGzipBytes(value)) : value;

type UpsertAction = ReturnType<typeof upsertPluginUserData>;

interface JournalSnapshot {
  current: JournalCommittedValueV1;
  encoded: string | undefined;
  wipe: string | null;
  isCurrent: () => boolean;
}

const isRecordedUpsert = (
  entry: OperationLogEntry,
  id: string,
  encoded: string,
): boolean => {
  const { op } = entry;
  if (
    entry.rejectedAt !== undefined ||
    entry.reducerRejectedAt !== undefined ||
    op.entityType !== 'PLUGIN_USER_DATA' ||
    op.entityId !== id ||
    op.opType !== OpType.Update ||
    op.actionType !== ActionType.PLUGIN_UPSERT_USER_DATA
  )
    return false;
  const data = extractEntityFromPayload(op.payload, 'pluginUserData');
  return data?.['id'] === id && data['data'] === encoded;
};

/** Reads the committed journal view and connects a reservation to the capture effect. */
@Injectable({ providedIn: 'root' })
export class JournalProfileStorage {
  private readonly _state = inject(Store).selectSignal(selectPluginUserDataFeatureState);
  private readonly _capture = inject(OperationCaptureService);
  private readonly _hydration = inject(HydrationStateService);
  private readonly _frontier = inject(TabSeqFrontierService);
  private readonly _lock = inject(LockService);
  private readonly _log = inject(OperationLogStoreService);
  private readonly _appends = inject(JournalAppendTracker);

  reserve(action: UpsertAction): ReturnType<JournalAppendTracker['reserve']>['result'] {
    return this._appends.reserve(action).result;
  }

  async readCommitted(entityId: string): Promise<JournalCommittedValueV1> {
    if (
      !entityId.startsWith(JOURNAL_PLUGIN_ID + ':') ||
      !isJournalKey(entityId.slice(JOURNAL_PLUGIN_ID.length + 1))
    )
      return UNREAD;
    try {
      return await this.locked(
        async () => (await this.readLocked(entityId))?.current ?? UNREAD,
      );
    } catch {
      return UNREAD;
    }
  }

  locked<T>(read: () => Promise<T>): Promise<T> {
    return this._lock.request(LOCK_NAMES.OPERATION_LOG, read);
  }

  async readLocked(entityId: string): Promise<JournalSnapshot | undefined> {
    if (!this._canRead()) return undefined;
    const state = this._state();
    const entries = state.filter(({ id }) => id === entityId);
    const wipes = state.filter(({ id }) => id === JOURNAL_WIPE_ID);
    if (entries.length > 1 || wipes.length > 1) return undefined;
    const encoded = entries[0]?.data;
    const wipeValue = wipes[0]?.data;
    const isCurrent = (): boolean => this._canRead() && this._state() === state;
    const seq = await this._log.getLastSeq();
    if (!this._frontier.isSaveSafeAt(seq) || !isCurrent()) return undefined;

    const current = entries.length ? await this._decode(encoded) : ABSENT;
    const wipe = wipes.length
      ? typeof wipeValue === 'string'
        ? readJournalWipeVersion(await decode(wipeValue).catch(() => undefined))
        : null
      : 'absent';
    return isCurrent() ? { current, encoded, wipe, isCurrent } : undefined;
  }

  async findOwnAppendLocked(
    id: string,
    encoded: string,
    identity: JournalAppendIdentity,
  ): Promise<OperationLogEntry | undefined> {
    const entry = await this._log.getOpById(identity.opId);
    if (
      entry?.source === 'local' &&
      entry.op.clientId === identity.clientId &&
      isRecordedUpsert(entry, id, encoded)
    ) {
      return entry;
    }
    return undefined;
  }

  async findOtherAppendLocked(
    id: string,
    encoded: string,
    clientId: string,
  ): Promise<JournalAppendAddress | undefined> {
    const baseline = await this._log.loadStateCache();
    const tail = await this._log.getOpsAfterSeq(baseline?.lastAppliedOpSeq ?? 0);
    // A replacement or a later write breaks attribution, even if its value is identical.
    const latest = tail
      .reverse()
      .find(
        ({ op }) =>
          isFullStateOpType(op.opType) ||
          (op.entityType === 'PLUGIN_USER_DATA' &&
            (op.entityId === id || op.entityIds?.includes(id) || !op.entityId)),
      );
    if (
      latest?.source === 'remote' &&
      latest.applicationStatus === 'applied' &&
      latest.op.clientId !== clientId &&
      isRecordedUpsert(latest, id, encoded)
    ) {
      return { opId: latest.op.id, clientId: latest.op.clientId, seq: latest.seq };
    }
    return undefined;
  }

  private _canRead(): boolean {
    return (
      !this._capture.hasUnrecoveredPersistFailure() &&
      this._capture.getPendingCount() === 0 &&
      !this._hydration.isHydrationInProgress() &&
      !this._hydration.isHydrationFallbackActive() &&
      !this._hydration.isApplyingRemoteOps() &&
      !getDeferredActions().length
    );
  }

  private async _decode(encoded: string | undefined): Promise<JournalCommittedValueV1> {
    if (typeof encoded !== 'string') return UNREAD;
    try {
      const value = await decode(encoded);
      const parsed = parseJournalValue(value);
      return parsed ? { state: 'value', ver: parsed.ver, value } : UNREAD;
    } catch {
      return UNREAD;
    }
  }
}
