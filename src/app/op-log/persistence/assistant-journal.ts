import { extractEntityFromPayload } from '@sp/sync-core';
import {
  ActionType,
  isMultiEntityPayload,
  Operation,
  OpType,
} from '../core/operation.types';
import { STORE_NAMES, SINGLETON_KEY, OPS_INDEXES } from './db-keys.const';
import { OpLogDbAdapter, OpLogTx } from './op-log-db-adapter';
import { encodeOperation } from './compact/operation-codec.service';
import { rebaseLocalClockOnDurable } from './operation-log-clock.util';
import { StoredOperationLogEntry, VectorClockEntry } from './operation-log-store-rows';
import { TabSeqFrontierService } from './tab-seq-frontier.service';
import { CURRENT_SCHEMA_VERSION } from './schema-migration.service';
import {
  AssistantAttemptPlan,
  AssistantAttemptScope,
  AssistantAttemptStatus,
  AssistantCommitAdmission,
  AssistantCommittedOutcome,
  AssistantOperationRef,
  AssistantPreparedPair,
  unknownAssistantAttempt,
} from './assistant-journal.types';

const TELOS_PREFIX = 'sp-telos:';
const EPOCH_KEY = 'assistant-commit:epoch';
const proposalKey = (lineId: string, proposalId: string): string =>
  'assistant-commit:proposal:' + JSON.stringify([lineId, proposalId]);
const attemptKey = (attemptId: string): string => 'assistant-commit:attempt:' + attemptId;

interface AssistantJournalEpoch {
  readonly epoch: string;
}

interface AssistantAttemptIndex {
  readonly proposalKey: string;
}

interface AssistantProposalEntry {
  readonly epoch: string;
  readonly plan: AssistantAttemptPlan;
  readonly result: { readonly state: 'begin' | 'failed' } | AssistantCommittedOutcome;
}

export type AssistantEvidenceGuard = (tx: OpLogTx) => Promise<boolean>;

export interface AssistantCommittedAttempt {
  readonly epoch: string;
  readonly plan: AssistantAttemptPlan;
  readonly result: AssistantCommittedOutcome;
}

export type AssistantJournalEntry =
  | AssistantJournalEpoch
  | AssistantAttemptIndex
  | AssistantProposalEntry;

export const invalidateAssistantJournal = (tx: OpLogTx): Promise<void> =>
  tx.delete(STORE_NAMES.META, EPOCH_KEY);

type BeginResult =
  | { state: 'begun' }
  | { state: 'existing'; status: AssistantAttemptStatus };
type FinishResult =
  | { status: AssistantAttemptStatus; replay?: undefined }
  | { status: AssistantCommittedOutcome; replay: 'applied' | 'pending' };

type TransactionResult =
  | { status: AssistantAttemptStatus; pair?: undefined }
  | { status: AssistantCommittedOutcome; pair: AssistantPreparedPair };

const validPlan = (plan: AssistantAttemptPlan): boolean => {
  const refs = [plan.offered, plan.decision, plan.fact, plan.outcome];
  return (
    [
      plan.attemptId,
      plan.lineId,
      plan.proposalId,
      plan.clientId,
      plan.profileId,
      plan.executorId,
    ].every(Boolean) &&
    Number.isSafeInteger(plan.generation) &&
    plan.generation >= 0 &&
    refs.every(({ opId, entityId }) => !!opId && entityId.startsWith(TELOS_PREFIX)) &&
    new Set(refs.map((ref) => ref.opId)).size === refs.length &&
    new Set(refs.map((ref) => ref.entityId)).size === refs.length &&
    plan.fact.entityId.startsWith(TELOS_PREFIX + 'assistant-kr-value:')
  );
};

const matchesOperation = (
  op: Operation,
  ref: AssistantOperationRef,
  clientId: string,
): boolean => {
  if (
    op.id !== ref.opId ||
    op.entityId !== ref.entityId ||
    op.actionType !== ActionType.PLUGIN_UPSERT_USER_DATA ||
    op.opType !== OpType.Update ||
    op.entityType !== 'PLUGIN_USER_DATA' ||
    op.clientId !== clientId ||
    op.schemaVersion !== CURRENT_SCHEMA_VERSION ||
    !isMultiEntityPayload(op.payload) ||
    op.payload.entityChanges.length !== 0 ||
    (op.entityIds !== undefined &&
      (op.entityIds.length !== 1 || op.entityIds[0] !== ref.entityId))
  ) {
    return false;
  }
  const value = extractEntityFromPayload(op.payload, 'pluginUserData');
  return value?.['id'] === ref.entityId && typeof value['data'] === 'string';
};

const matchesScope = (
  plan: AssistantAttemptPlan,
  scope: AssistantAttemptScope,
): boolean =>
  plan.lineId === scope.lineId &&
  plan.profileId === scope.profileId &&
  plan.generation === scope.generation &&
  (scope.httpsOrigin === undefined ||
    plan.httpsOrigin === undefined ||
    plan.httpsOrigin === scope.httpsOrigin) &&
  (scope.accountId === undefined ||
    plan.accountId === undefined ||
    plan.accountId === scope.accountId);

const toStatus = (entry: AssistantProposalEntry): AssistantAttemptStatus => {
  const { attemptId } = entry.plan;
  if (entry.result.state === 'committed') return entry.result;
  if (entry.result.state === 'failed') return { state: 'failed', attemptId };
  return unknownAssistantAttempt(attemptId);
};

const findAttempt = async (
  tx: OpLogTx,
  attemptId: string,
): Promise<AssistantProposalEntry | undefined> => {
  const [epoch, index] = await Promise.all([
    tx.get<AssistantJournalEpoch>(STORE_NAMES.META, EPOCH_KEY),
    tx.get<AssistantAttemptIndex>(STORE_NAMES.META, attemptKey(attemptId)),
  ]);
  if (!epoch || !index) return undefined;
  const entry = await tx.get<AssistantProposalEntry>(STORE_NAMES.META, index.proposalKey);
  if (entry?.epoch === epoch.epoch && entry.plan.attemptId === attemptId) return entry;
  return undefined;
};

const plannedRowsAreAbsent = async (
  tx: OpLogTx,
  { fact, outcome }: AssistantAttemptPlan,
): Promise<boolean> => {
  const keys = await Promise.all(
    [fact, outcome].map(({ opId }) =>
      tx.getKeyFromIndex(STORE_NAMES.OPS, OPS_INDEXES.BY_ID, opId),
    ),
  );
  return keys.every((key) => key === undefined);
};

const buildLocalEntry = (
  op: AssistantPreparedPair['fact'],
  appliedAt: number,
): Omit<StoredOperationLogEntry, 'seq'> => ({
  op: encodeOperation(op),
  source: 'local',
  appliedAt,
});

const rebasePair = (
  pair: AssistantPreparedPair,
  durable: VectorClockEntry | undefined,
  clientId: string,
): AssistantPreparedPair => {
  const factClock = rebaseLocalClockOnDurable(
    durable?.clock ?? {},
    pair.fact.vectorClock,
    clientId,
  );
  const outcomeClock = rebaseLocalClockOnDurable(
    factClock,
    pair.outcome.vectorClock,
    clientId,
  );
  return {
    fact: { ...pair.fact, vectorClock: factClock },
    outcome: { ...pair.outcome, vectorClock: outcomeClock },
  };
};

/** Storage for the host port, using the op-log store's adopted connection. */
export class AssistantJournal {
  constructor(
    private readonly _db: OpLogDbAdapter,
    private readonly _frontier: TabSeqFrontierService,
  ) {}

  begin(
    plan: AssistantAttemptPlan,
    isFirstAdmission: () => boolean,
    evidence?: AssistantEvidenceGuard,
  ): Promise<BeginResult> {
    return this._db.transaction(
      [STORE_NAMES.META, STORE_NAMES.CLIENT_ID, STORE_NAMES.OPS],
      'readwrite',
      async (tx) => {
        const key = proposalKey(plan.lineId, plan.proposalId);
        const [existing, index, clientId, epoch] = await Promise.all([
          tx.get<AssistantProposalEntry>(STORE_NAMES.META, key),
          tx.get<AssistantAttemptIndex>(STORE_NAMES.META, attemptKey(plan.attemptId)),
          tx.get<string>(STORE_NAMES.CLIENT_ID, SINGLETON_KEY),
          tx.get<AssistantJournalEpoch>(STORE_NAMES.META, EPOCH_KEY),
        ]);
        if (existing || index) {
          const attemptId = existing?.plan.attemptId ?? plan.attemptId;
          const prior = await findAttempt(tx, attemptId);
          return {
            state: 'existing',
            status:
              prior && proposalKey(prior.plan.lineId, prior.plan.proposalId) === key
                ? toStatus(prior)
                : unknownAssistantAttempt(attemptId),
          };
        }
        if (
          clientId !== plan.clientId ||
          !validPlan(plan) ||
          (evidence && !(await evidence(tx))) ||
          !isFirstAdmission()
        ) {
          return { state: 'existing', status: unknownAssistantAttempt(plan.attemptId) };
        }

        const currentEpoch = epoch ?? { epoch: crypto.randomUUID() };
        const entry: AssistantProposalEntry = {
          epoch: currentEpoch.epoch,
          plan,
          result: { state: 'begin' },
        };
        await Promise.all([
          ...(epoch ? [] : [tx.put(STORE_NAMES.META, currentEpoch, EPOCH_KEY)]),
          tx.put(STORE_NAMES.META, entry, key),
          tx.put(
            STORE_NAMES.META,
            { proposalKey: key } satisfies AssistantAttemptIndex,
            attemptKey(plan.attemptId),
          ),
        ]);
        return { state: 'begun' };
      },
    );
  }

  status(
    attemptId: string,
    scope?: AssistantAttemptScope,
  ): Promise<AssistantAttemptStatus> {
    return this._db.transaction([STORE_NAMES.META], 'readonly', async (tx) => {
      const entry = await findAttempt(tx, attemptId);
      if (!entry || (scope && !matchesScope(entry.plan, scope)))
        return unknownAssistantAttempt(attemptId);
      return toStatus(entry);
    });
  }

  readCommitted(
    attemptId: string,
    scope: AssistantAttemptScope,
    evidence?: AssistantEvidenceGuard,
  ): Promise<AssistantCommittedAttempt | undefined> {
    return this._db.transaction(
      [STORE_NAMES.META, STORE_NAMES.CLIENT_ID, STORE_NAMES.OPS],
      'readonly',
      async (tx) => {
        const entry = await findAttempt(tx, attemptId);
        if (
          entry?.result.state !== 'committed' ||
          !matchesScope(entry.plan, scope) ||
          (evidence && !(await evidence(tx)))
        ) {
          return undefined;
        }
        return { epoch: entry.epoch, plan: entry.plan, result: entry.result };
      },
    );
  }

  recordRefusal(
    attemptId: string,
    isExecutorStopped: (plan: AssistantAttemptPlan) => boolean,
  ): Promise<AssistantAttemptStatus> {
    return this._db.transaction(
      [STORE_NAMES.META, STORE_NAMES.OPS],
      'readwrite',
      async (tx) => {
        const entry = await findAttempt(tx, attemptId);
        if (!entry) return unknownAssistantAttempt(attemptId);
        if (entry.result.state !== 'begin') return toStatus(entry);
        if (
          (await plannedRowsAreAbsent(tx, entry.plan)) &&
          isExecutorStopped(entry.plan)
        ) {
          return this._recordFailure(tx, entry);
        }
        return unknownAssistantAttempt(attemptId);
      },
    );
  }

  async commit(
    attemptId: string,
    executorId: string,
    pair: AssistantPreparedPair,
    recheck: (plan: AssistantAttemptPlan) => AssistantCommitAdmission,
    replay: (committed: AssistantPreparedPair) => boolean,
    evidence?: AssistantEvidenceGuard,
  ): Promise<FinishResult> {
    const written = await this._db.transaction<TransactionResult>(
      [
        STORE_NAMES.META,
        STORE_NAMES.OPS,
        STORE_NAMES.VECTOR_CLOCK,
        STORE_NAMES.CLIENT_ID,
      ],
      'readwrite',
      async (tx) => {
        const entry = await findAttempt(tx, attemptId);
        if (!entry) return { status: unknownAssistantAttempt(attemptId) };
        if (entry.result.state !== 'begin' || entry.plan.executorId !== executorId) {
          return { status: toStatus(entry) };
        }
        const [clientId, clock, absent] = await Promise.all([
          tx.get<string>(STORE_NAMES.CLIENT_ID, SINGLETON_KEY),
          tx.get<VectorClockEntry>(STORE_NAMES.VECTOR_CLOCK, SINGLETON_KEY),
          plannedRowsAreAbsent(tx, entry.plan),
        ]);
        if (!absent) return { status: unknownAssistantAttempt(attemptId) };
        if (
          clientId !== entry.plan.clientId ||
          !matchesOperation(pair.fact, entry.plan.fact, clientId) ||
          !matchesOperation(pair.outcome, entry.plan.outcome, clientId)
        ) {
          return { status: await this._recordFailure(tx, entry) };
        }
        const admission =
          evidence && !(await evidence(tx)) ? 'refused' : recheck(entry.plan);
        if (admission === 'refused')
          return { status: await this._recordFailure(tx, entry) };
        if (admission !== 'admitted')
          return { status: unknownAssistantAttempt(attemptId) };
        const { fact, outcome } = rebasePair(pair, clock, clientId);
        const now = Date.now();
        const [factSeq, outcomeSeq] = await Promise.all([
          tx.add(STORE_NAMES.OPS, buildLocalEntry(fact, now)),
          tx.add(STORE_NAMES.OPS, buildLocalEntry(outcome, now)),
          tx.put(
            STORE_NAMES.VECTOR_CLOCK,
            { clock: outcome.vectorClock, lastUpdate: now } satisfies VectorClockEntry,
            SINGLETON_KEY,
          ),
        ]);
        const status: AssistantCommittedOutcome = {
          state: 'committed',
          attemptId,
          fact: { opId: fact.id, entityId: fact.entityId, seq: factSeq },
          outcome: { opId: outcome.id, entityId: outcome.entityId, seq: outcomeSeq },
        };
        await tx.put(
          STORE_NAMES.META,
          { ...entry, result: status } satisfies AssistantProposalEntry,
          proposalKey(entry.plan.lineId, entry.plan.proposalId),
        );
        return { status, pair: { fact, outcome } };
      },
    );
    if (!written.pair) return { status: written.status };
    if (replay(written.pair)) {
      this._frontier.observeOwnWrite(written.status.fact.seq);
      this._frontier.observeOwnWrite(written.status.outcome.seq);
      return { status: written.status, replay: 'applied' };
    }
    this._frontier.markUnappliedWrite();
    return { status: written.status, replay: 'pending' };
  }

  private async _recordFailure(
    tx: OpLogTx,
    entry: AssistantProposalEntry,
  ): Promise<AssistantAttemptStatus> {
    const updated: AssistantProposalEntry = { ...entry, result: { state: 'failed' } };
    await tx.put(
      STORE_NAMES.META,
      updated,
      proposalKey(entry.plan.lineId, entry.plan.proposalId),
    );
    return toStatus(updated);
  }
}
