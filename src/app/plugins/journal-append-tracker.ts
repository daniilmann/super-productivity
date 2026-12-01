import { Injectable } from '@angular/core';
import type { Action } from '@ngrx/store';
import { StorageQuotaExceededError } from '../op-log/core/errors/sync-errors';

export interface JournalAppendIdentity {
  opId: string;
  clientId: string;
}

export interface JournalAppendAddress extends JournalAppendIdentity {
  seq: number;
}

export type JournalAppendResult =
  | ({ state: 'committed' } & JournalAppendAddress)
  | { state: 'failed' }
  | { state: 'unknown' };

export interface JournalAppendReservation {
  result: Promise<JournalAppendResult>;
  attempted?: JournalAppendIdentity;
}

interface PendingAppend extends JournalAppendReservation {
  finish: (result: JournalAppendResult) => void;
  outcome?: JournalAppendResult;
}

@Injectable({ providedIn: 'root' })
export class JournalAppendTracker {
  private readonly _pending = new WeakMap<Action, PendingAppend>();

  reserve(action: Action): JournalAppendReservation {
    const pending = this._pending.get(action);
    if (pending) return pending;
    let finish!: (result: JournalAppendResult) => void;
    const result = new Promise<JournalAppendResult>((resolve) => (finish = resolve));
    const reservation = { result, finish };
    this._pending.set(action, reservation);
    return reservation;
  }

  start(action: Action, op: { id: string; clientId: string }): void {
    const reservation = this._pending.get(action);
    if (reservation) reservation.attempted = { opId: op.id, clientId: op.clientId };
  }

  committed(action: Action, seq: number): void {
    const reservation = this._pending.get(action);
    if (reservation?.attempted) {
      reservation.outcome = { state: 'committed', ...reservation.attempted, seq };
    }
  }

  aborted(action: Action, error: unknown): void {
    const reservation = this._pending.get(action);
    if (
      reservation &&
      (error instanceof StorageQuotaExceededError ||
        (error instanceof DOMException && error.name === 'AbortError'))
    ) {
      reservation.outcome = { state: 'failed' };
    }
  }

  release(action: Action, fallback: JournalAppendResult = { state: 'unknown' }): void {
    const reservation = this._pending.get(action);
    this._pending.delete(action);
    reservation?.finish(reservation.outcome ?? fallback);
  }
}
