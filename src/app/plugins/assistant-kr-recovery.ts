import type {
  KrHostOperations,
  KrLine,
} from '../../../electron/assistant-exchange/kr-host-protocol';
import type {
  AssistantAttemptRecovery,
  AssistantAttemptStatus,
} from '../op-log/persistence/assistant-journal.types';
import { unknownAssistantAttempt } from '../op-log/persistence/assistant-journal.types';
import {
  isKrKey,
  isUuid,
  OFFERED,
  readExactKrProjection,
  readKrProposalIds,
  readKrSnapshot,
} from './assistant-kr-journal-projection';
import type { PluginUserDataState } from './plugin-persistence.model';

const PREFIX = 'sp-telos:';

export const readKrRecoveryCandidates = (
  krRef: string,
  lineId: string,
  readEntities: () => PluginUserDataState,
  isLive: () => boolean,
): Promise<string[] | undefined> | undefined => {
  if (!isLive() || !isKrKey(krRef)) return undefined;
  const entities = readEntities();
  const offered = entities.flatMap(({ id, data }) =>
    id.startsWith(PREFIX + OFFERED) ? [{ key: id.slice(PREFIX.length), raw: data }] : [],
  );
  return readKrProposalIds(
    krRef,
    lineId,
    offered,
    () => isLive() && readEntities() === entities,
  );
};

interface KrRecoveryPorts {
  readonly raw: (key: string) => string | undefined;
  readonly isCurrent: (exact: ReadonlyMap<string, string | undefined>) => boolean;
  readonly read: (query: AssistantAttemptRecovery) => Promise<AssistantAttemptStatus>;
}

export const readKrRecovery = async (
  { attemptId, proposalId, krRef, offered, decision }: KrHostOperations['recover'][0],
  scope: KrLine,
  { raw, isCurrent, read }: KrRecoveryPorts,
): Promise<AssistantAttemptStatus> => {
  const unknown = unknownAssistantAttempt(attemptId);
  if (
    !isUuid(attemptId) ||
    !isUuid(proposalId) ||
    !isKrKey(krRef) ||
    offered.key !== OFFERED + proposalId
  )
    return unknown;
  const snapshot = await readKrSnapshot(krRef, raw, isCurrent);
  if (!snapshot) return unknown;
  const exact = await readExactKrProjection(
    { krRef, snapshot },
    [offered, decision],
    raw,
  );
  if (!exact || !isCurrent(exact)) return unknown;
  const offeredWrapper = exact.get(offered.key);
  const decisionWrapper = exact.get(decision.key);
  if (offeredWrapper === undefined || decisionWrapper === undefined) return unknown;
  const result = await read({
    scope,
    attemptId,
    proposalId,
    offered: { entityId: PREFIX + offered.key, wrapper: offeredWrapper },
    decision: { entityId: PREFIX + decision.key, wrapper: decisionWrapper },
  });
  return isCurrent(exact) ? result : unknown;
};
