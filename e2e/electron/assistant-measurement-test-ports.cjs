const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { resolve } = require('node:path');

const krRef = 'kr:10000000-0000-4000-8000-000000000001';
const scope = {
  profileId: 'synthetic-assistant-dialogue',
  generation: 1,
  lineId: 'test-line',
};
const kr = {
  kind: 'kr',
  v: 2,
  ver: '10000000-0000-4000-8000-000000000011',
  at: Date.UTC(2026, 10, 18, 9, 7),
  objectiveKey: 'objective:10000000-0000-4000-8000-000000000003',
  statement: 'Удержание участников',
  baseline: '2',
  target: '4',
  dataSource: 'Тестовый журнал',
  status: 'closed',
  outcome: 'achieved',
  closureReason: 'Проверено вручную',
  history: [],
};

const createMeasurementTestPorts = (worktree) => {
  const telos = resolve(worktree);
  require('ts-node').register({
    transpileOnly: true,
    moduleTypes: { [resolve(telos, 'src/**/*.ts')]: 'cjs' },
  });
  const { createAssistantKrCoordinator } = require(
    resolve(telos, 'src/app/assistant-kr-proposals.ts'),
  );
  const { canonicalJson } = require(resolve(telos, 'src/core/records.ts'));

  const ownerTurns = new Map();
  const journal = new Map();
  const offered = [];
  const attempts = [];
  const reads = [];
  const receipts = new Map();
  let bytes = canonicalJson(kr);
  const entries = () => ({ [krRef]: bytes });
  const snapshot = () => ({ bytes, wipeBytes: undefined });
  const inScope = (candidate) =>
    candidate.profileId === scope.profileId &&
    candidate.generation === scope.generation &&
    candidate.lineId === scope.lineId;
  const coordinator = createAssistantKrCoordinator({
    getVerifiedScope: () => scope,
    readOwnerTurn: async (id) => ownerTurns.get(id),
    readSnapshot: async () => ({ entries: entries() }),
    readJournal: async (lineId) =>
      lineId === scope.lineId ? Object.fromEntries(journal) : {},
    appendJournal: async (lineId, { key, value }) => {
      if (lineId !== scope.lineId) return false;
      if (journal.has(key)) return journal.get(key) === value;
      journal.set(key, value);
      return true;
    },
    now: () => kr.at,
    newId: randomUUID,
  });

  return {
    krRef,
    scope,
    source: kr.statement,
    rememberTurn: (id, body) => {
      const { input } = JSON.parse(Buffer.from(body).toString('utf8'));
      assert.equal(typeof input, 'string');
      ownerTurns.set(id, { scope, text: input, krEntries: entries() });
    },
    changeSnapshot: () => {
      bytes = canonicalJson({ ...kr, ver: randomUUID(), at: kr.at + 1 });
    },
    inspect: () => ({
      scope,
      snapshot: snapshot(),
      offered,
      attempts,
      reads,
      journal: [...journal.values()].map((record) => JSON.parse(record)),
    }),
    ports: {
      registerOffered: async (offer, candidate) => {
        const proposalId = await coordinator.registerOffered(candidate, offer);
        offered.push({ ...offer, proposalId });
        return proposalId;
      },
      validateMeasurementChoice: async (candidate, proposalId, approvedValue) => {
        if (typeof coordinator.canPrepareApproval === 'function') {
          return coordinator.canPrepareApproval(candidate, proposalId, approvedValue);
        }
        const token = await coordinator.prepareApproval(
          candidate,
          proposalId,
          approvedValue,
        );
        return typeof token === 'string' && token.length > 0;
      },
      readMeasurementSnapshot: async (candidate, ref) =>
        inScope(candidate) && ref === krRef ? snapshot() : undefined,
      applyMeasurement: async (request) => {
        attempts.push(structuredClone(request));
        const { scope: candidate, proposalId, approvedValue, attemptId } = request;
        const current = snapshot();
        if (
          !inScope(candidate) ||
          request.krRef !== krRef ||
          request.snapshot.bytes !== current.bytes ||
          request.snapshot.wipeBytes !== current.wipeBytes
        ) {
          return undefined;
        }
        const token = await coordinator.prepareApproval(
          candidate,
          proposalId,
          approvedValue,
        );
        if (!token || !(await coordinator.approve(candidate, token))) return undefined;
        // The real coordinator has recorded the decision. The protected port
        // reports a pending handoff; the native commit is outside this fixture.
        const receipt = { proposalId, attemptId, status: 'pending' };
        receipts.set(attemptId, receipt);
        return receipt;
      },
      readMeasurementAttempt: async (candidate, attemptId) => {
        reads.push({ scope: candidate, attemptId });
        return inScope(candidate) ? receipts.get(attemptId) : undefined;
      },
    },
  };
};

module.exports = { createMeasurementTestPorts };
