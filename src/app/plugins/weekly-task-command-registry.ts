import { inject, Injectable } from '@angular/core';
import type {
  AcceptedRef,
  WeeklyEnqueue,
  WeeklyIntentReply,
  WeeklyIntentRequest,
  WeeklyTaskCommand,
} from '@super-productivity/plugin-api';
import { createEquals } from 'typia';
import { ClientIdService } from '../core/util/client-id.service';
import {
  canonicalWeeklyJson,
  hashWeeklyJson,
} from '../features/tasks/weekly-planning/weekly-command-receipt';
import { WeeklyTaskService } from '../features/tasks/weekly-planning/weekly-task.service';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { findWeeklyCommandReceipt } from '../op-log/persistence/weekly-command-log';

interface Reservation {
  readonly fingerprint: Promise<string | undefined>;
  readonly clientId: Promise<string | null>;
  readonly result: Promise<AcceptedRef>;
}

const UNKNOWN = { state: 'unknown' } as const;
const isRequest = createEquals<WeeklyIntentRequest>();

const readRequest = (value: unknown): WeeklyIntentRequest => {
  if (
    typeof value === 'object' &&
    value !== null &&
    'intent' in value &&
    typeof value.intent === 'object' &&
    value.intent !== null &&
    'version' in value.intent &&
    typeof value.intent.version === 'number' &&
    value.intent.version !== 1
  ) {
    throw new Error('unsupportedFormat');
  }
  if (
    !isRequest(value) ||
    !value.intent.taskId.trim() ||
    !value.intent.requestId.trim() ||
    !value.intent.expectedToken.trim()
  ) {
    throw new Error('invalidInput');
  }
  return value;
};

const requireCurrent = (isCurrent: () => boolean): void => {
  if (!isCurrent()) throw new Error('weeklyTaskUnavailable');
};

@Injectable({ providedIn: 'root' })
export class WeeklyTaskCommandRegistry {
  readonly #clientIds = inject(ClientIdService);
  readonly #log = inject(OperationLogStoreService);
  readonly #tasks = inject(WeeklyTaskService);
  readonly #requests = new Map<string, Reservation>();

  async run(
    pluginId: string,
    request: WeeklyIntentRequest,
    enqueue: WeeklyEnqueue,
    isCurrent: () => boolean,
  ): Promise<WeeklyIntentReply> {
    requireCurrent(isCurrent);
    const { intent, mode } = readRequest(request);
    const key = JSON.stringify([pluginId, intent.requestId]);
    const fingerprint = Promise.resolve(canonicalWeeklyJson(intent))
      .then(hashWeeklyJson)
      .catch(() => undefined);
    const existing = this.#requests.get(key);
    if (existing) return this._join(existing, fingerprint, isCurrent);
    if (mode === 'reconcile') {
      return this._reconcile(pluginId, intent.requestId, fingerprint, isCurrent);
    }

    const command = structuredClone(intent);
    let resolve!: (accepted: AcceptedRef) => void;
    let reject!: (error: unknown) => void;
    const result = new Promise<AcceptedRef>((onAccepted, onRejected) => {
      resolve = onAccepted;
      reject = onRejected;
    });
    // The queue may reject before a join finishes checking the fingerprint and client.
    void result.catch(() => undefined);
    const clientId = Promise.resolve().then(() =>
      this.#clientIds.loadCommittedClientId(),
    );
    const reservation = { fingerprint, clientId, result };
    this.#requests.set(key, reservation);
    try {
      void enqueue(() => this._submit(pluginId, command, reservation, isCurrent)).then(
        resolve,
        reject,
      );
    } catch (error) {
      reject(error);
    }
    return this._join(reservation, fingerprint, isCurrent);
  }

  private async _join(
    reservation: Reservation,
    fingerprint: Reservation['fingerprint'],
    isCurrent: () => boolean,
  ): Promise<WeeklyIntentReply> {
    try {
      const [clientId, expected, actual] = await Promise.all([
        reservation.clientId,
        reservation.fingerprint,
        fingerprint,
      ]);
      if (clientId !== (await this.#clientIds.loadCommittedClientId())) return UNKNOWN;
      requireCurrent(isCurrent);
      if (expected !== actual) throw new Error('requestIdConflict');
      const accepted = await reservation.result;
      return clientId === (await this.#clientIds.loadCommittedClientId())
        ? accepted
        : UNKNOWN;
    } finally {
      requireCurrent(isCurrent);
    }
  }

  private async _reconcile(
    pluginId: string,
    requestId: string,
    fingerprint: Reservation['fingerprint'],
    isCurrent: () => boolean,
  ): Promise<WeeklyIntentReply> {
    try {
      const [clientId, commandSha256] = await Promise.all([
        this.#clientIds.loadCommittedClientId(),
        fingerprint,
      ]);
      if (!clientId || !commandSha256) return UNKNOWN;
      requireCurrent(isCurrent);
      const entries = await this.#log.getOpsAfterSeq(0).catch(() => undefined);
      if (!entries || clientId !== (await this.#clientIds.loadCommittedClientId())) {
        return UNKNOWN;
      }
      return (
        findWeeklyCommandReceipt(entries, {
          pluginId,
          requestId,
          clientId,
          commandSha256,
        }) ?? UNKNOWN
      );
    } finally {
      requireCurrent(isCurrent);
    }
  }

  private async _submit(
    pluginId: string,
    command: WeeklyTaskCommand,
    reservation: Reservation,
    isCurrent: () => boolean,
  ): Promise<AcceptedRef> {
    requireCurrent(isCurrent);
    const [clientId, commandSha256] = await Promise.all([
      reservation.clientId,
      reservation.fingerprint,
    ]);
    if (!clientId || !commandSha256) throw new Error('weeklyTaskUnavailable');
    const { requestId } = command;
    const entries = await this.#log.getOpsAfterSeq(0);
    requireCurrent(isCurrent);
    const previous = findWeeklyCommandReceipt(entries, {
      pluginId,
      requestId,
      clientId,
      commandSha256,
    });
    if (previous?.state === 'accepted') return previous;
    if (previous) throw new Error('requestIdConflict');

    if (
      command.kind === 'setPriority' ||
      command.kind === 'setReturnReason' ||
      (command.kind === 'reopen' && command.restoreToken !== undefined)
    ) {
      throw new Error('unsupportedFormat');
    }
    const resultId = crypto.randomUUID();
    const { opId } = await this.#tasks.executeActiveLifecycle(command, {
      clientId,
      isCurrent,
      receipt: { pluginId, commandSha256, resultId },
    });
    return { state: 'accepted', ref: { opId, resultId } };
  }
}
