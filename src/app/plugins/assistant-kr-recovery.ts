import type {
  KrHostOperations,
  KrLine,
  KrRecoveryAttempt,
} from '../../../electron/assistant-exchange/kr-host-protocol';
import type { KrRecord } from '../../../electron/assistant-exchange/kr-document';
import type {
  AssistantAttemptRecovery,
  AssistantAttemptStatus,
} from '../op-log/persistence/assistant-journal.types';
import {
  isKrKey,
  isUuid,
  OFFERED,
  readExactKrProjection,
  readJournalHead,
  readKrJournal,
  readKrProposalIds,
} from './assistant-kr-journal-projection';
import type { PluginUserDataState } from './plugin-persistence.model';

const PREFIX = 'sp-telos:';

interface KrRecoveryProjection {
  readonly id: string;
  readonly krRef: string;
  readonly entities: PluginUserDataState;
  readonly proposalIds: readonly string[];
}

const readKrRecoveryCandidates = (
  krRef: string,
  lineId: string,
  entities: PluginUserDataState,
  isLive: () => boolean,
): Promise<string[] | undefined> | undefined => {
  if (!isLive() || !isKrKey(krRef)) return undefined;
  const offered = entities.flatMap(({ id, data }) =>
    id.startsWith(PREFIX + OFFERED) ? [{ key: id.slice(PREFIX.length), raw: data }] : [],
  );
  return readKrProposalIds(krRef, lineId, offered, isLive);
};

interface KrRecoveryPorts {
  readonly isCurrent: () => boolean;
  readonly hasPendingWrite: (entityId: string) => boolean;
  readonly read: (
    queries: readonly AssistantAttemptRecovery[],
    isCurrent: () => boolean,
  ) => Promise<AssistantAttemptStatus[] | undefined>;
}

interface KrRecoveryReader {
  candidates(
    krRef: string,
    isLive: () => boolean,
  ): Promise<KrHostOperations['recoveryCandidates'][1] | undefined>;
  recover(
    command: KrHostOperations['recover'][0],
    isLive: () => boolean,
  ): Promise<KrHostOperations['recover'][1] | undefined> | undefined;
}

const sameRecord = (left: KrRecord | undefined, right: KrRecord): boolean =>
  left?.key === right.key && left.value === right.value;

const isApproved = (record: KrRecord | undefined): boolean =>
  !!record && readJournalHead(record.value)?.status === 'approved';

const readKrRecovery = async (
  { id: recoveryId, target, attempts }: KrHostOperations['recover'][0],
  projection: KrRecoveryProjection,
  scope: KrLine,
  { isCurrent, hasPendingWrite, read }: KrRecoveryPorts,
): Promise<AssistantAttemptStatus[] | undefined> => {
  const { entities, krRef, proposalIds } = projection;
  if (
    recoveryId !== projection.id ||
    target.krRef !== krRef ||
    attempts.length > proposalIds.length
  )
    return undefined;
  const current = new Map(entities.map(({ id, data }) => [id, data]));
  const inspected = new Set<string>();
  const raw = (key: string): string | undefined => {
    const entityId = PREFIX + key;
    inspected.add(entityId);
    return current.get(entityId);
  };
  if (!isCurrent() || !(await readExactKrProjection(target, [], raw))) return undefined;

  const byProposal = new Map(attempts.map((attempt) => [attempt.proposalId, attempt]));
  const queries: AssistantAttemptRecovery[] = [];
  for (const proposalId of proposalIds) {
    const records = await readKrJournal(proposalId, raw, isCurrent);
    if (!records?.length) return undefined;
    const attempt = byProposal.get(proposalId);
    const decision = records.at(-1);
    if (isApproved(decision) !== !!attempt) return undefined;
    if (attempt) {
      const query = recoveryQuery(attempt, scope, records[0], decision, raw);
      if (!query) return undefined;
      queries.push(query);
    }
  }
  const isLive = (): boolean =>
    isCurrent() && Array.from(inspected).every((id) => !hasPendingWrite(id));
  return attempts.length === queries.length ? read(queries, isLive) : undefined;
};

export const createKrRecoveryReader = (
  scope: KrLine,
  readEntities: () => PluginUserDataState,
  hasPendingWrite: (key: string) => boolean,
  read: KrRecoveryPorts['read'],
): KrRecoveryReader => {
  let projection: KrRecoveryProjection | undefined;
  return {
    candidates: async (krRef: string, isLive: () => boolean) => {
      projection = undefined;
      const entities = readEntities();
      const current = (): boolean => isLive() && readEntities() === entities;
      const proposalIds = await readKrRecoveryCandidates(
        krRef,
        scope.lineId,
        entities,
        current,
      );
      if (!proposalIds || !current()) return undefined;
      const id = crypto.randomUUID();
      projection = { id, krRef, entities, proposalIds };
      return { id, proposalIds };
    },
    recover: (command: KrHostOperations['recover'][0], isLive: () => boolean) => {
      const captured = projection;
      projection = undefined;
      if (!captured) return undefined;
      return readKrRecovery(command, captured, scope, {
        isCurrent: () => isLive() && readEntities() === captured.entities,
        hasPendingWrite,
        read,
      });
    },
  };
};

const recoveryQuery = (
  { attemptId, proposalId, offered, decision }: KrRecoveryAttempt,
  scope: KrLine,
  first: KrRecord,
  last: KrRecord | undefined,
  raw: (key: string) => string | undefined,
): AssistantAttemptRecovery | undefined => {
  if (
    !isUuid(attemptId) ||
    !sameRecord(first, offered) ||
    !sameRecord(last, decision) ||
    readJournalHead(decision.value)?.ver !== attemptId
  )
    return undefined;
  const link = (key: string): AssistantAttemptRecovery['offered'] | undefined => {
    const wrapper = raw(key);
    return wrapper === undefined ? undefined : { entityId: PREFIX + key, wrapper };
  };
  const offeredLink = link(offered.key);
  const decisionLink = link(decision.key);
  if (!offeredLink || !decisionLink) return undefined;
  const fact = link('assistant-kr-value:' + attemptId);
  const outcome = link('assistant-outcome:' + attemptId);
  return {
    scope,
    attemptId,
    proposalId,
    offered: offeredLink,
    decision: decisionLink,
    fact,
    outcome,
  };
};
