import {
  matchesOperation,
  matchesRecoveryLink,
  plannedRowsAreAbsent,
} from './assistant-journal-operations';
import { STORE_NAMES, SINGLETON_KEY } from './db-keys.const';
import { OpLogDbAdapter, OpLogTx } from './op-log-db-adapter';
import { encodeOperation } from './compact/operation-codec.service';
import { rebaseLocalClockOnDurable } from './operation-log-clock.util';
import { StoredOperationLogEntry, VectorClockEntry } from './operation-log-store-rows';
import { TabSeqFrontierService } from './tab-seq-frontier.service';
import {
  AssistantAttemptPlan,
  AssistantAttemptRecovery,
  AssistantAttemptScope,
  AssistantAttemptStatus,
  AssistantCommitAdmission,
  AssistantCommittedOutcome,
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
  if (
    entry?.epoch === epoch.epoch &&
    entry.plan.attemptId === attemptId &&
    index.proposalKey === proposalKey(entry.plan.lineId, entry.plan.proposalId)
  )
    return entry;
  return undefined;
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

  recover(
    queries: readonly AssistantAttemptRecovery[],
  ): Promise<AssistantAttemptStatus[]> {
    return this._db.transaction(
      [STORE_NAMES.META, STORE_NAMES.CLIENT_ID, STORE_NAMES.OPS],
      'readonly',
      (tx) => Promise.all(queries.map((query) => this._recover(tx, query))),
    );
  }

  private async _recover(
    tx: OpLogTx,
    {
      attemptId,
      proposalId,
      scope,
      offered,
      decision,
      fact,
      outcome,
    }: AssistantAttemptRecovery,
  ): Promise<AssistantAttemptStatus> {
    const unknown = unknownAssistantAttempt(attemptId);
    const entry = await findAttempt(tx, attemptId);
    if (!entry || entry.result.state === 'begin') return unknown;
    const { plan } = entry;
    if (
      plan.proposalId !== proposalId ||
      !matchesScope(plan, scope) ||
      plan.httpsOrigin !== scope.httpsOrigin ||
      plan.accountId !== scope.accountId ||
      (await tx.get<string>(STORE_NAMES.CLIENT_ID, SINGLETON_KEY)) !== plan.clientId
    )
      return unknown;
    const committed = entry.result.state === 'committed';
    if (committed ? !fact || !outcome : !!fact || !!outcome) return unknown;
    const links = [
      matchesRecoveryLink(tx, plan.offered, plan.clientId, offered),
      matchesRecoveryLink(tx, plan.decision, plan.clientId, decision),
    ];
    if (fact && outcome) {
      links.push(
        matchesRecoveryLink(tx, plan.fact, plan.clientId, fact),
        matchesRecoveryLink(tx, plan.outcome, plan.clientId, outcome),
      );
    } else {
      links.push(plannedRowsAreAbsent(tx, plan));
    }
    return (await Promise.all(links)).every(Boolean) ? toStatus(entry) : unknown;
  }

  recordRefusal(
    attemptId: string,
    isExecutorStopped: (plan: AssistantAttemptPlan) => boolean,
  ): Promise<AssistantAttemptStatus> {
    return this._db.transaction(
      [STORE_NAMES.META, STORE_NAMES.OPS, STORE_NAMES.CLIENT_ID],
      'readwrite',
      async (tx) => {
        const entry = await findAttempt(tx, attemptId);
        if (
          !entry ||
          (await tx.get<string>(STORE_NAMES.CLIENT_ID, SINGLETON_KEY)) !==
            entry.plan.clientId
        )
          return unknownAssistantAttempt(attemptId);
        if (entry.result.state === 'committed') return toStatus(entry);
        if (!(await plannedRowsAreAbsent(tx, entry.plan)))
          return unknownAssistantAttempt(attemptId);
        if (entry.result.state === 'failed') return toStatus(entry);
        if (isExecutorStopped(entry.plan)) {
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
