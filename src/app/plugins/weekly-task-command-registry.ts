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
import { isValidWeeklyReason } from '../features/tasks/weekly-planning/weekly-task-state';
import { WeeklyRestoreArchivePending } from '../features/tasks/weekly-planning/weekly-restore-action';
import { WeeklyTaskService } from '../features/tasks/weekly-planning/weekly-task.service';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { WeeklyCommandLog } from '../op-log/persistence/weekly-command-log';
import { WeeklyOpsFreshness } from '../op-log/persistence/weekly-ops-freshness.service';
import { LockService } from '../op-log/sync/lock.service';
import { isWeeklyCommandId } from './weekly-task-message';

type ExecuteActiveWeeklyCommand = (
  command: Extract<
    WeeklyTaskCommand,
    { kind: Parameters<WeeklyTaskService['executeActiveCommand']>[0]['kind'] }
  >,
  admission: Parameters<WeeklyTaskService['executeActiveCommand']>[1],
) => ReturnType<WeeklyTaskService['executeActiveCommand']>;

interface Reservation {
  readonly fingerprint: Promise<string | undefined>;
  readonly clientId: Promise<string | null>;
  readonly result: Promise<AcceptedRef>;
}

const needsArchiveCompletion = ({ kind }: WeeklyTaskCommand): boolean =>
  kind === 'reopen' || kind === 'setReturnReason';

const UNKNOWN = { state: 'unknown' } as const;
class UnprovenWeeklyReceipt extends Error {}
const isRequest = createEquals<WeeklyIntentRequest>();

const hasValidArguments = (intent: WeeklyTaskCommand): boolean => {
  if ('reason' in intent && !isValidWeeklyReason(intent.reason)) return false;
  switch (intent.kind) {
    case 'plan':
      return (
        Number.isSafeInteger(intent.week.startUtc) &&
        Number.isSafeInteger(intent.week.endUtc) &&
        intent.week.startUtc < intent.week.endUtc &&
        isWeeklyCommandId(intent.week.endDate) &&
        isWeeklyCommandId(intent.week.zone)
      );
    case 'reopen':
      return intent.restoreToken === undefined || isWeeklyCommandId(intent.restoreToken);
    case 'setReturnReason':
      return isWeeklyCommandId(intent.assignmentId);
    case 'setPriority':
      return isWeeklyCommandId(intent.expectedPriorityToken);
    default:
      return true;
  }
};

export const readWeeklyIntentRequest = (value: unknown): WeeklyIntentRequest => {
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
    !isWeeklyCommandId(value.intent.taskId) ||
    !isWeeklyCommandId(value.intent.requestId) ||
    !isWeeklyCommandId(value.intent.expectedToken) ||
    !hasValidArguments(value.intent)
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
  readonly #commands = new WeeklyCommandLog(
    inject(OperationLogStoreService),
    this.#clientIds,
    inject(WeeklyOpsFreshness),
    inject(LockService),
  );
  readonly #tasks = inject(WeeklyTaskService);
  readonly #requests = new Map<string, Reservation>();

  async run(
    pluginId: string,
    request: WeeklyIntentRequest,
    enqueue: WeeklyEnqueue,
    isCurrent: () => boolean,
    apply: ExecuteActiveWeeklyCommand = (command, admission) =>
      this.#tasks.executeActiveCommand(command, admission),
  ): Promise<WeeklyIntentReply> {
    requireCurrent(isCurrent);
    const { intent, mode } = readWeeklyIntentRequest(request);
    const key = JSON.stringify([pluginId, intent.requestId]);
    const fingerprint = Promise.resolve(canonicalWeeklyJson(intent))
      .then(hashWeeklyJson)
      .catch(() => undefined);
    const existing = this.#requests.get(key);
    if (existing) return this._join(existing, fingerprint, isCurrent);
    if (mode === 'reconcile') {
      return this._reconcile(pluginId, intent, fingerprint, isCurrent);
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
      void enqueue(() =>
        this._submit(pluginId, command, reservation, isCurrent, apply),
      ).then(resolve, (error: unknown) => {
        if (error instanceof WeeklyRestoreArchivePending) this.#requests.delete(key);
        reject(error);
      });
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
    } catch (error) {
      if (error instanceof UnprovenWeeklyReceipt) return UNKNOWN;
      throw error;
    } finally {
      requireCurrent(isCurrent);
    }
  }

  private async _reconcile(
    pluginId: string,
    command: WeeklyTaskCommand,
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
      const previous = await this.#commands.find(
        { pluginId, requestId: command.requestId, clientId, commandSha256 },
        true,
      );
      if (previous?.state === 'accepted' && needsArchiveCompletion(command)) {
        try {
          await this.#tasks.resumeArchiveReopen(previous.ref.opId, clientId, isCurrent);
        } catch {
          return UNKNOWN;
        }
      }
      return previous ?? UNKNOWN;
    } finally {
      requireCurrent(isCurrent);
    }
  }

  private async _submit(
    pluginId: string,
    command: WeeklyTaskCommand,
    reservation: Reservation,
    isCurrent: () => boolean,
    apply: ExecuteActiveWeeklyCommand,
  ): Promise<AcceptedRef> {
    requireCurrent(isCurrent);
    const [clientId, commandSha256] = await Promise.all([
      reservation.clientId,
      reservation.fingerprint,
    ]);
    if (!clientId || !commandSha256) throw new Error('weeklyTaskUnavailable');
    const { requestId } = command;
    const previous = await this.#commands.find({
      pluginId,
      requestId,
      clientId,
      commandSha256,
    });
    requireCurrent(isCurrent);
    if (previous?.state === 'accepted') {
      if (needsArchiveCompletion(command)) {
        await this.#tasks.resumeArchiveReopen(previous.ref.opId, clientId, isCurrent);
      }
      return previous;
    }
    if (previous) throw new UnprovenWeeklyReceipt();

    const resultId = crypto.randomUUID();
    const { opId } = await apply(command, {
      clientId,
      isCurrent,
      receipt: { pluginId, commandSha256, resultId },
    });
    return { state: 'accepted', ref: { opId, resultId } };
  }
}
