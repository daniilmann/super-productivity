import type { WeeklyIntentReply } from '@super-productivity/plugin-api';
import type { ClientIdService } from '../../core/util/client-id.service';
import type { LockService } from '../sync/lock.service';
import {
  assertWeeklyActiveOperation,
  isReceiptedWeeklyOutcome,
} from '../../features/tasks/weekly-planning/weekly-active-outcome';
import {
  readWeeklyCommandReceipt,
  type WeeklyCommandReceipt,
} from '../../features/tasks/weekly-planning/weekly-command-receipt';
import { assertWeeklyRestoreOperation } from '../../features/tasks/weekly-planning/weekly-restore-outcome';
import { LOCK_NAMES } from '../core/operation-log.const';
import {
  ActionType,
  extractActionPayload,
  type OperationLogEntry,
} from '../core/operation.types';
import type { OperationLogStoreService } from './operation-log-store.service';
import type { WeeklyOpsFreshness } from './weekly-ops-freshness.service';

interface CommandIdentity {
  readonly clientId: string;
  readonly pluginId: string;
  readonly requestId: string;
  readonly commandSha256: string;
}

const readReceipt = (
  { op, source, reducerRejectedAt }: OperationLogEntry,
  clientId: string,
): { key: string; receipt: WeeklyCommandReceipt } | undefined => {
  // An upload rejection can follow a local acceptance. Reducer rejection cannot.
  if (
    source !== 'local' ||
    reducerRejectedAt !== undefined ||
    op.clientId !== clientId ||
    (op.actionType !== ActionType.TASK_SHARED_UPDATE &&
      op.actionType !== ActionType.TASK_SHARED_RESTORE)
  ) {
    return undefined;
  }
  try {
    const payload = extractActionPayload(op.payload);
    const receipt = readWeeklyCommandReceipt(payload['weeklyCommandReceipt']);
    const outcome = assertWeeklyActiveOperation(op.actionType, payload, op);
    const requestId = isReceiptedWeeklyOutcome(outcome)
      ? outcome.requestId
      : assertWeeklyRestoreOperation(op.actionType, payload, op)?.requestId;
    if (receipt && requestId) {
      return { key: JSON.stringify([receipt.pluginId, requestId]), receipt };
    }
  } catch {
    // An unreadable row supplies no acceptance evidence.
  }
  return undefined;
};

type ReceiptRef = { opId: string; receipt: WeeklyCommandReceipt };

interface ReceiptIndex {
  readonly basis: WeeklyOpsFreshness['installedBasis'];
  readonly clientId: string;
  readonly prunedThrough: number | null;
  readonly refs: Map<string, string[]>;
  seq: number;
}

export class WeeklyCommandLog {
  private _index?: ReceiptIndex;

  constructor(
    private readonly _log: OperationLogStoreService,
    private readonly _clientIds: ClientIdService,
    private readonly _freshness: WeeklyOpsFreshness,
    private readonly _locks: LockService,
  ) {}

  async find(
    identity: CommandIdentity,
    reconcile = false,
  ): Promise<WeeklyIntentReply | undefined> {
    const key = JSON.stringify([identity.pluginId, identity.requestId]);
    let matches: ReceiptRef[] | undefined;
    try {
      matches = await this._locks.request(LOCK_NAMES.OPERATION_LOG, async () => {
        const { clientId } = identity;
        const basis = this._freshness.installedBasis;
        const actualClientId = await this._clientIds.loadCommittedClientId();
        const prunedThrough = await this._log.getPrunedThrough();
        if (clientId !== actualClientId) {
          this._index = undefined;
          return undefined;
        }
        const current = this._index;
        const index =
          basis &&
          prunedThrough !== null &&
          current?.basis === basis &&
          current.clientId === clientId &&
          current.prunedThrough === prunedThrough
            ? current
            : {
                basis,
                clientId,
                prunedThrough,
                seq: 0,
                refs: new Map<string, string[]>(),
              };
        this._index = undefined;
        await this._extend(index);
        const found: ReceiptRef[] = [];
        for (const opId of index.refs.get(key) ?? []) {
          const entry = await this._log.getOpById(opId);
          const match = entry && readReceipt(entry, clientId);
          if (match?.key === key) found.push({ opId, receipt: match.receipt });
        }
        if (basis !== this._freshness.installedBasis) return undefined;
        if (basis && prunedThrough !== null) this._index = index;
        return found;
      });
    } catch (error) {
      if (!reconcile) throw error;
      return { state: 'unknown' };
    }
    if (!matches) return { state: 'unknown' };
    if (matches.some(({ receipt }) => receipt.commandSha256 !== identity.commandSha256)) {
      throw new Error('requestIdConflict');
    }
    if (matches.length > 1) return { state: 'unknown' };
    const match = matches.at(0);
    return (
      match && {
        state: 'accepted',
        ref: { opId: match.opId, resultId: match.receipt.resultId },
      }
    );
  }

  private async _extend(index: ReceiptIndex): Promise<void> {
    for (const entry of await this._log.getOpsAfterSeq(index.seq)) {
      index.seq = Math.max(index.seq, entry.seq);
      const result = readReceipt(entry, index.clientId);
      if (!result) continue;
      const ids = index.refs.get(result.key);
      if (ids) ids.push(entry.op.id);
      else index.refs.set(result.key, [entry.op.id]);
    }
  }
}
