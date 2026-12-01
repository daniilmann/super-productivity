import { inject, Injectable } from '@angular/core';
import type {
  JournalCaptureAddressV1,
  JournalCaptureRequestV1,
  JournalProfileBindingV1,
} from '../../../packages/plugin-api/src/journal-profile';
import { ClientIdService } from '../core/util/client-id.service';
import { WEB_JOURNAL_PROFILE } from '../imex/sync/web-journal-profile';
import { isReducerRejectedAction } from '../root-store/meta/reducer-failure-guard.meta-reducer';
import {
  JournalAppendAddress,
  JournalAppendReservation,
  JournalAppendResult,
  JournalAppendTracker,
} from './journal-append-tracker';
import {
  canAppendJournalValue,
  createJournalCaptureV1,
  JournalCapturePorts,
  JournalCaptureV1,
  JournalDeliveryEvidence,
} from './journal-profile-capture';
import { JournalProfileStorage, JournalSnapshotProof } from './journal-profile-storage';
import { JOURNAL_PLUGIN_ID, parseJournalValue } from './journal-profile-value';
import {
  MIN_PLUGIN_PERSIST_INTERVAL_MS,
  PluginUserData,
} from './plugin-persistence.model';
import { PluginUserPersistenceService } from './plugin-user-persistence.service';
import { SaveStateService } from './save-confirmation/save-state.service';
import { upsertPluginUserData } from './store/plugin.actions';
import { encodeForPersist } from './util/plugin-data-codec';
import { composeId } from './util/plugin-persistence-key.util';

/** Created by the host for the canonical registration shared by the view and executor. */
export interface JournalCaptureOrigin {
  readonly binding: JournalProfileBindingV1;
  readonly generation: string;
  /** Checks the original Document and plugin registration synchronously. */
  isCurrent(): boolean;
  /** Starts sync using the admission of this original command. */
  triggerSync(): void;
}

interface LocalAppend {
  request: Readonly<JournalCaptureRequestV1>;
  optimistic: PluginUserData;
  reservation: JournalAppendReservation;
  previous: JournalSnapshotProof;
  result?: JournalAppendResult;
  address?: JournalAppendAddress;
  rejected?: boolean;
}

type CaptureAppends = Map<string, LocalAppend>;
type StillCurrent = () => boolean;

const UNKNOWN = { state: 'unknown' } as const;
const UNREAD = { state: 'unread' } as const;
const journalId = (key: string): string => composeId(JOURNAL_PLUGIN_ID, key);

@Injectable({ providedIn: 'root' })
export class JournalProfileAdapter {
  private readonly _profile = inject(WEB_JOURNAL_PROFILE, { optional: true });
  private readonly _storage = inject(JournalProfileStorage);
  private readonly _tracker = inject(JournalAppendTracker);
  private readonly _persistence = inject(PluginUserPersistenceService);
  private readonly _saveState = inject(SaveStateService);
  private readonly _client = inject(ClientIdService);
  private readonly _turns = new Map<string, Promise<void>>();
  private readonly _lastDispatch = new Map<string, number>();
  // Keep the unresolved dispatches visible to other host registrations in this area.
  private readonly _unresolved = new Map<string, LocalAppend>();

  createCapture(origin: JournalCaptureOrigin): JournalCaptureV1 {
    const { binding, generation } = origin;
    const appends: CaptureAppends = new Map();
    const isCurrent = (): boolean =>
      this._profile?.captureGeneration === generation && origin.isCurrent();
    return createJournalCaptureV1({
      isCaptureReady: (token) => token === binding && isCurrent(),
      readCommitted: (_token, key) =>
        this._storage.locked(async () => {
          if (!isCurrent()) return { current: UNREAD, wipe: null };
          const snapshot = await this._storage.readLocked(journalId(key));
          return snapshot && isCurrent()
            ? { current: snapshot.current, wipe: snapshot.wipe }
            : { current: UNREAD, wipe: null };
        }),
      append: (_token, request) =>
        this._withAppendTurn(request.key, () =>
          this._append(request, generation, isCurrent, appends),
        ),
      proveOutcome: (_token, request) => this._proveOutcome(request, isCurrent, appends),
      triggerSync: () => {
        origin.triggerSync();
      },
      readDeliveryReceipt: (_token, address) =>
        this._publishReceipt(address, isCurrent, appends, (receipt) => receipt),
      publishDeliveryReceipt: (_token, address, publish) =>
        this._publishReceipt(address, isCurrent, appends, publish),
    });
  }

  private _withAppendTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
    const result = (this._turns.get(key) ?? Promise.resolve()).then(run);
    const tail = result
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this._turns.get(key) === tail) this._turns.delete(key);
      });
    this._turns.set(key, tail);
    return result;
  }

  private async _append(
    request: Readonly<JournalCaptureRequestV1>,
    generation: string,
    isCurrent: StillCurrent,
    appends: CaptureAppends,
  ): ReturnType<JournalCapturePorts['append']> {
    if (!isCurrent()) return 'rejected';
    const value = parseJournalValue(request.value, request.ver);
    if (!value) return 'rejected';
    const id = journalId(request.key);
    const lastDispatch = this._lastDispatch.get(id);
    if (lastDispatch !== undefined) {
      const delay = lastDispatch + MIN_PLUGIN_PERSIST_INTERVAL_MS - performance.now();
      if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
    if (!isCurrent()) return 'rejected';
    const encoded = await encodeForPersist(request.value);
    const dispatched = await this._storage.locked(async () => {
      const snapshot = await this._storage.readLocked(id);
      if (!isCurrent()) return 'rejected';
      if (
        !snapshot ||
        snapshot.current.state === 'unread' ||
        snapshot.wipe === null ||
        !snapshot.isCurrent() ||
        this._unresolved.has(id)
      )
        return 'unknown';
      const { current, wipe } = snapshot;
      const previous =
        current.state === 'value'
          ? parseJournalValue(current.value, current.ver)
          : undefined;
      if (
        current.state === 'value' &&
        current.ver === request.ver &&
        current.value === request.value
      )
        return 'unknown';
      if (
        wipe !== request.expectedWipe ||
        !canAppendJournalValue(current, request.base, value, previous)
      )
        return 'rejected';

      const action = upsertPluginUserData({ pluginUserData: { id, data: encoded } });
      const reservation = this._tracker.reserve(action);
      const previousSnapshot = {
        seq: snapshot.seq,
        encoded: snapshot.encoded,
        wipeEncoded: snapshot.wipeEncoded,
      };
      const append: LocalAppend = {
        request,
        optimistic: action.pluginUserData,
        reservation,
        previous: previousSnapshot,
      };
      const settled = reservation.result.then((result) =>
        this._observeResult(id, append, result),
      );
      if (
        !this._profile?.reserveLocalAppend(generation, settled, (stillOldArea) =>
          this._storage.locked(
            async () =>
              (await this._reconcileAppendLocked(id, append, stillOldArea)) !== 'unknown',
          ),
        )
      ) {
        this._tracker.release(action);
        return 'rejected';
      }
      appends.set(request.requestId, append);
      this._unresolved.set(id, append);
      this._lastDispatch.set(id, performance.now());
      this._persistence.dispatchJournalWrite(action);
      if (isReducerRejectedAction(action)) {
        this._tracker.release(action, { state: 'failed' });
        if (snapshot.isCurrent()) {
          append.rejected = true;
          this._forgetUnresolved(id, append);
          return 'rejected';
        }
      }
      return append;
    });
    if (typeof dispatched === 'string') return dispatched;

    // The effect acquires OPERATION_LOG to write. The caller waits after releasing it.
    const result = await dispatched.reservation.result;
    return result.state === 'committed' ? 'committed' : 'unknown';
  }

  private _observeResult(
    id: string,
    append: LocalAppend,
    result: JournalAppendResult,
  ): boolean {
    append.result = result;
    if (result.state === 'committed') {
      this._recordCommit(id, append, result);
      return true;
    }
    return append.rejected === true;
  }

  private _recordCommit(
    id: string,
    append: LocalAppend,
    address: JournalAppendAddress,
  ): void {
    append.address = address;
    this._storage.rememberProof(id, {
      ...append.previous,
      encoded: append.optimistic.data,
      append: address,
    });
    this._forgetUnresolved(id, append);
  }

  private _forgetUnresolved(id: string, append: LocalAppend): void {
    if (this._unresolved.get(id) === append) this._unresolved.delete(id);
  }

  private _proveOutcome(
    request: Readonly<JournalCaptureRequestV1>,
    isCurrent: StillCurrent,
    appends: CaptureAppends,
  ): ReturnType<NonNullable<JournalCapturePorts['proveOutcome']>> {
    return this._storage.locked(async () => {
      if (!isCurrent()) return 'unknown';
      const id = journalId(request.key);
      const append = appends.get(request.requestId);
      if (append) return this._reconcileAppendLocked(id, append, isCurrent);
      const snapshot = await this._storage.readLocked(id);
      const current = snapshot?.current;
      if (
        snapshot?.encoded === undefined ||
        snapshot.wipe !== request.expectedWipe ||
        current?.state !== 'value' ||
        current.ver !== request.ver ||
        current.value !== request.value ||
        this._unresolved.get(id)?.request.value === request.value
      )
        return 'unknown';
      const clientId = await this._client.loadCommittedClientId();
      const other =
        clientId &&
        (await this._storage.findOtherAppendLocked(id, snapshot.encoded, clientId));
      return other && snapshot.isCurrent() && isCurrent() ? 'foreign' : 'unknown';
    });
  }

  private async _reconcileAppendLocked(
    id: string,
    append: LocalAppend,
    isCurrent: StillCurrent,
  ): Promise<'committed' | 'rejected' | 'unknown'> {
    if (!isCurrent() || !append.result) return 'unknown';
    if (append.address) return 'committed';
    if (append.rejected) return 'rejected';

    const attempted = append.reservation.attempted;
    const observed = attempted
      ? await this._storage.observeOwnAppendLocked(id, append.optimistic.data, attempted)
      : 'absent';
    if (observed === 'absent' && append.result.state === 'failed') {
      const restored = await this._storage.restoreAbortedAppendLocked(
        append.optimistic,
        append.previous,
        isCurrent,
      );
      if (!restored) return 'unknown';
      append.rejected = true;
      this._storage.rememberProof(id, append.previous);
      this._forgetUnresolved(id, append);
      return 'rejected';
    }
    if (typeof observed === 'string') return 'unknown';
    const proof = {
      ...append.previous,
      encoded: append.optimistic.data,
      append: observed,
    };
    const snapshot = await this._storage.readLocked(id, proof);
    if (
      !snapshot ||
      snapshot.current.state === 'unread' ||
      snapshot.wipe !== append.request.expectedWipe ||
      !snapshot.isCurrent() ||
      !isCurrent()
    )
      return 'unknown';

    this._recordCommit(id, append, observed);
    return 'committed';
  }

  private async _publishReceipt<T>(
    address: JournalCaptureAddressV1,
    isCurrent: StillCurrent,
    appends: CaptureAppends,
    publish: (evidence: JournalDeliveryEvidence) => T,
  ): Promise<T> {
    let sync: JournalDeliveryEvidence['sync'] = 'ok';
    try {
      sync = await this._saveState.readSyncStatus();
    } catch {
      return publish({ sync, receipt: UNKNOWN });
    }

    const publication = { sent: false };
    try {
      return await this._storage.locked(async () => {
        const evidence = await this._readReceiptLocked(address, isCurrent, appends);
        const receipt = evidence?.isCurrent() && isCurrent() ? evidence.receipt : UNKNOWN;
        publication.sent = true;
        return publish({ sync, receipt });
      });
    } catch (error) {
      if (publication.sent) throw error;
      return publish({ sync, receipt: UNKNOWN });
    }
  }

  private async _readReceiptLocked(
    { key, requestId, ver }: JournalCaptureAddressV1,
    isCurrent: StillCurrent,
    appends: CaptureAppends,
  ): Promise<
    { receipt: JournalDeliveryEvidence['receipt']; isCurrent: StillCurrent } | undefined
  > {
    const append = appends.get(requestId);
    if (
      !append?.address ||
      append.request.key !== key ||
      append.request.ver !== ver ||
      !isCurrent()
    )
      return undefined;
    const id = journalId(key);
    const snapshot = await this._storage.readLocked(id);
    if (
      snapshot?.encoded !== append.optimistic.data ||
      snapshot.wipe !== append.request.expectedWipe ||
      snapshot.current.state !== 'value' ||
      snapshot.current.ver !== ver ||
      snapshot.current.value !== append.request.value
    )
      return undefined;
    const receipt = await this._saveState.readJournalReceipt(
      id,
      append.optimistic.data,
      append.address,
    );
    const clientId = await this._client.loadCommittedClientId();
    return clientId === append.address.clientId
      ? { receipt, isCurrent: snapshot.isCurrent }
      : undefined;
  }
}
