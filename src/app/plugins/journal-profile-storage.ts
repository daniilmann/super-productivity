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
import { PluginUserData } from './plugin-persistence.model';
import { PluginUserPersistenceService } from './plugin-user-persistence.service';
import { upsertPluginUserData } from './store/plugin.actions';
import {
  restoreAbortedJournalValue,
  selectPluginUserDataFeatureState,
} from './store/plugin-user-data.reducer';
import { decodePersistedGzipBytes, SENTINEL } from './util/plugin-data-codec';
import { composeId } from './util/plugin-persistence-key.util';

export const JOURNAL_WIPE_ID = composeId(JOURNAL_PLUGIN_ID, 'meta:wipe');
const UNREAD = { state: 'unread' } as const;
const ABSENT = { state: 'absent' } as const;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const decode = async (value: string): Promise<string> =>
  value.startsWith(SENTINEL) ? utf8.decode(await decodePersistedGzipBytes(value)) : value;

type UpsertAction = ReturnType<typeof upsertPluginUserData>;

export interface JournalSnapshotProof {
  seq: number;
  encoded: string | undefined;
  wipeEncoded: string | undefined;
  append?: JournalAppendAddress;
}

interface JournalSnapshot extends JournalSnapshotProof {
  current: JournalCommittedValueV1;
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
    (entry.applicationStatus !== undefined && entry.applicationStatus !== 'applied') ||
    op.entityType !== 'PLUGIN_USER_DATA' ||
    op.entityId !== id ||
    op.opType !== OpType.Update ||
    op.actionType !== ActionType.PLUGIN_UPSERT_USER_DATA
  )
    return false;
  const data = extractEntityFromPayload(op.payload, 'pluginUserData');
  return data?.['id'] === id && data['data'] === encoded;
};

const touchesPluginData = ({ op }: OperationLogEntry, ...ids: string[]): boolean =>
  op.entityType === 'PLUGIN_USER_DATA' &&
  (!op.entityId || ids.some((id) => op.entityId === id || op.entityIds?.includes(id)));

/** Reads the committed journal view and connects a reservation to the capture effect. */
@Injectable({ providedIn: 'root' })
export class JournalProfileStorage {
  private readonly _store = inject(Store);
  private readonly _state = this._store.selectSignal(selectPluginUserDataFeatureState);
  private readonly _capture = inject(OperationCaptureService);
  private readonly _hydration = inject(HydrationStateService);
  private readonly _frontier = inject(TabSeqFrontierService);
  private readonly _lock = inject(LockService);
  private readonly _log = inject(OperationLogStoreService);
  private readonly _appends = inject(JournalAppendTracker);
  private readonly _persistence = inject(PluginUserPersistenceService);
  private readonly _proofs = new Map<string, JournalSnapshotProof>();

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

  async readLocked(
    entityId: string,
    candidate?: JournalSnapshotProof,
  ): Promise<JournalSnapshot | undefined> {
    const failed = this._capture.hasUnrecoveredPersistFailure();
    const proof = candidate ?? (failed ? this._proofs.get(entityId) : undefined);
    if ((failed && !proof) || !this._canRead(entityId)) return undefined;
    const state = this._state();
    const entries = state.filter(({ id }) => id === entityId);
    const wipes = state.filter(({ id }) => id === JOURNAL_WIPE_ID);
    if (entries.length > 1 || wipes.length > 1) return undefined;
    const encoded = entries[0]?.data;
    const wipeValue = wipes[0]?.data;
    const isCurrent = (): boolean =>
      this._canRead(entityId) &&
      this._state() === state &&
      this._capture.hasUnrecoveredPersistFailure() === failed;
    const seq = await this._log.getLastSeq();
    if (!this._frontier.isSaveSafeAt(seq) || !isCurrent()) return undefined;
    if (
      proof &&
      (proof.encoded !== encoded ||
        proof.wipeEncoded !== wipeValue ||
        !(await this._matchesProofLocked(entityId, seq, proof)))
    )
      return undefined;

    const current = entries.length ? await this._decode(encoded) : ABSENT;
    const wipe = wipes.length
      ? typeof wipeValue === 'string'
        ? readJournalWipeVersion(await decode(wipeValue).catch(() => undefined))
        : null
      : 'absent';
    if (!isCurrent()) return undefined;
    return { current, encoded, wipe, wipeEncoded: wipeValue, seq, isCurrent };
  }

  rememberProof(id: string, proof: JournalSnapshotProof): void {
    // Keep the global failure recorded. This evidence can only reopen one key and its wipe.
    if (this._capture.hasUnrecoveredPersistFailure()) this._proofs.set(id, proof);
  }

  async restoreAbortedAppendLocked(
    optimistic: PluginUserData,
    proof: JournalSnapshotProof,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    const { id } = optimistic;
    const state = this._state();
    const canRestore = (): boolean =>
      isCurrent() &&
      this._canRead(id) &&
      this._capture.hasUnrecoveredPersistFailure() &&
      this._state() === state;
    if (!canRestore()) return false;
    const entries = state.filter((entry) => entry.id === id);
    const wipes = state.filter((entry) => entry.id === JOURNAL_WIPE_ID);
    // A later reducer pass can replace the entry even with identical bytes.
    if (
      entries.length !== 1 ||
      entries[0] !== optimistic ||
      wipes.length !== (proof.wipeEncoded === undefined ? 0 : 1) ||
      wipes[0]?.data !== proof.wipeEncoded
    )
      return false;

    const seq = await this._log.getLastSeq();
    if (
      !(await this._matchesProofLocked(id, seq, proof)) ||
      !this._frontier.isSaveSafeAt(seq) ||
      !canRestore()
    )
      return false;

    this._store.dispatch(restoreAbortedJournalValue(optimistic, proof.encoded));
    const restored = this._state().find((entry) => entry.id === id);
    return proof.encoded === undefined
      ? restored === undefined
      : restored?.data === proof.encoded;
  }

  private async _matchesProofLocked(
    id: string,
    seq: number,
    proof: JournalSnapshotProof,
  ): Promise<boolean> {
    if (seq <= proof.seq) return seq === proof.seq && !proof.append;
    const tail = await this._log.getOpsAfterSeq(proof.seq);
    if (tail.at(-1)?.seq !== seq) return false;
    // A changed key, wipe or full state invalidates the previously checked bytes.
    // Only the precise local append can extend this proof for the target key.
    let foundAppend = false;
    for (const entry of tail) {
      const { op } = entry;
      if (entry.seq === proof.append?.seq) {
        foundAppend =
          entry.source === 'local' &&
          op.id === proof.append.opId &&
          op.clientId === proof.append.clientId &&
          proof.encoded !== undefined &&
          isRecordedUpsert(entry, id, proof.encoded);
        if (!foundAppend) return false;
      } else if (
        isFullStateOpType(op.opType) ||
        touchesPluginData(entry, id, JOURNAL_WIPE_ID)
      ) {
        return false;
      }
    }
    return !proof.append || foundAppend;
  }

  async observeOwnAppendLocked(
    id: string,
    encoded: string,
    identity: JournalAppendIdentity,
  ): Promise<JournalAppendAddress | 'absent' | 'unknown'> {
    const entry = await this._log.getOpById(identity.opId);
    if (!entry) return 'absent';
    if (
      entry.source === 'local' &&
      entry.op.clientId === identity.clientId &&
      isRecordedUpsert(entry, id, encoded)
    ) {
      return { ...identity, seq: entry.seq };
    }
    return 'unknown';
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
        (entry) => isFullStateOpType(entry.op.opType) || touchesPluginData(entry, id),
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

  private _canRead(id: string): boolean {
    return (
      this._capture.getPendingCount() === 0 &&
      !this._hydration.isHydrationInProgress() &&
      !this._hydration.isHydrationFallbackActive() &&
      !this._hydration.isApplyingRemoteOps() &&
      !getDeferredActions().length &&
      !this._persistence.hasPendingWrite(id) &&
      !this._persistence.hasPendingWrite(JOURNAL_WIPE_ID)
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
