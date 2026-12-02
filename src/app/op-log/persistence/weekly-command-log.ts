import type { WeeklyIntentReply } from '@super-productivity/plugin-api';
import {
  assertWeeklyActiveOperation,
  readWeeklyActiveOutcome,
} from '../../features/tasks/weekly-planning/weekly-active-outcome';
import {
  readWeeklyCommandReceipt,
  type WeeklyCommandReceipt,
} from '../../features/tasks/weekly-planning/weekly-command-receipt';
import {
  ActionType,
  extractActionPayload,
  type OperationLogEntry,
} from '../core/operation.types';

interface CommandIdentity extends Pick<
  WeeklyCommandReceipt,
  'pluginId' | 'commandSha256'
> {
  readonly clientId: string;
  readonly requestId: string;
}

const readReceipt = (
  { op, source, reducerRejectedAt }: OperationLogEntry,
  { clientId, pluginId, requestId }: CommandIdentity,
): WeeklyCommandReceipt | undefined => {
  // An upload rejection can follow a local acceptance. Reducer rejection cannot.
  if (
    source !== 'local' ||
    reducerRejectedAt !== undefined ||
    op.clientId !== clientId ||
    op.actionType !== ActionType.TASK_SHARED_UPDATE
  ) {
    return undefined;
  }
  try {
    const payload = extractActionPayload(op.payload);
    const receipt = readWeeklyCommandReceipt(payload['weeklyCommandReceipt']);
    if (
      receipt?.pluginId === pluginId &&
      assertWeeklyActiveOperation(op.actionType, payload, op) &&
      readWeeklyActiveOutcome(payload['weeklyOutcome']).requestId === requestId
    ) {
      return receipt;
    }
  } catch {
    // An unreadable row supplies no acceptance evidence.
  }
  return undefined;
};

export const findWeeklyCommandReceipt = (
  entries: readonly OperationLogEntry[],
  identity: CommandIdentity,
): WeeklyIntentReply | undefined => {
  let result: WeeklyIntentReply | undefined;
  for (const entry of entries) {
    const receipt = readReceipt(entry, identity);
    if (!receipt) continue;
    if (receipt.commandSha256 !== identity.commandSha256) {
      throw new Error('requestIdConflict');
    }
    result = result
      ? { state: 'unknown' }
      : { state: 'accepted', ref: { opId: entry.op.id, resultId: receipt.resultId } };
  }
  return result;
};
