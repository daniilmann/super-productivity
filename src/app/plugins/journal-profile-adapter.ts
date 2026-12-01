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
  JournalAppendTracker,
} from './journal-append-tracker';
import {
  canAppendJournalValue,
  createJournalCaptureV1,
  JournalCapturePorts,
  JournalCaptureV1,
  JournalDeliveryEvidence,
} from './journal-profile-capture';
import { JOURNAL_WIPE_ID, JournalProfileStorage } from './journal-profile-storage';
import { JOURNAL_PLUGIN_ID, parseJournalValue } from './journal-profile-value';
import { MIN_PLUGIN_PERSIST_INTERVAL_MS } from './plugin-persistence.model';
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
  encoded: string;
  reservation: JournalAppendReservation;
  address?: JournalAppendAddress;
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
  private readonly _unresolved = new Map<string, Set<LocalAppend>>();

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
        this._persistence.hasPendingWrite(id) ||
        this._persistence.hasPendingWrite(JOURNAL_WIPE_ID)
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
      if (!this._profile?.reserveLocalAppend(generation, reservation.result))
        return 'rejected';
      const append: LocalAppend = { request, encoded, reservation };
      appends.set(request.requestId, append);
      this._trackResult(id, append);
      this._lastDispatch.set(id, performance.now());
      this._persistence.dispatchJournalWrite(action);
      if (isReducerRejectedAction(action)) {
        this._tracker.release(action, { state: 'failed' });
        return snapshot.isCurrent() ? 'rejected' : 'unknown';
      }
      return append;
    });
    if (typeof dispatched === 'string') return dispatched;

    // The effect acquires OPERATION_LOG to write. The caller waits after releasing it.
    const result = await dispatched.reservation.result;
    return result.state === 'committed' ? 'committed' : 'unknown';
  }

  private _trackResult(id: string, append: LocalAppend): void {
    const unresolved = this._unresolved.get(id) ?? new Set();
    unresolved.add(append);
    this._unresolved.set(id, unresolved);
    void append.reservation.result.then((result) => {
      if (result.state === 'committed') append.address = result;
      if (result.state !== 'unknown') this._forgetUnresolved(id, append);
    });
  }

  private _forgetUnresolved(id: string, append: LocalAppend): void {
    const unresolved = this._unresolved.get(id);
    unresolved?.delete(append);
    if (!unresolved?.size) this._unresolved.delete(id);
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
      if (append) {
        if (append.address) return 'committed';
        const attempted = append.reservation.attempted;
        if (!attempted) return 'unknown';
        const entry = await this._storage.findOwnAppendLocked(
          id,
          append.encoded,
          attempted,
        );
        if (!entry || !isCurrent()) return 'unknown';
        append.address = { ...attempted, seq: entry.seq };
        this._forgetUnresolved(id, append);
        return 'committed';
      }
      const snapshot = await this._storage.readLocked(id);
      const current = snapshot?.current;
      if (
        snapshot?.encoded === undefined ||
        snapshot.wipe !== request.expectedWipe ||
        current?.state !== 'value' ||
        current.ver !== request.ver ||
        current.value !== request.value ||
        [...(this._unresolved.get(id) ?? [])].some(
          ({ request: prior }) => prior.value === request.value,
        )
      )
        return 'unknown';
      const clientId = await this._client.loadCommittedClientId();
      const other =
        clientId &&
        (await this._storage.findOtherAppendLocked(id, snapshot.encoded, clientId));
      return other && snapshot.isCurrent() && isCurrent() ? 'foreign' : 'unknown';
    });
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
      snapshot?.encoded !== append.encoded ||
      snapshot.wipe !== append.request.expectedWipe ||
      snapshot.current.state !== 'value' ||
      snapshot.current.ver !== ver ||
      snapshot.current.value !== append.request.value
    )
      return undefined;
    const receipt = await this._saveState.readJournalReceipt(
      id,
      append.encoded,
      append.address,
    );
    const clientId = await this._client.loadCommittedClientId();
    return clientId === append.address.clientId
      ? { receipt, isCurrent: snapshot.isCurrent }
      : undefined;
  }
}
