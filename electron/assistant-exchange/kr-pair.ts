import { uuidv7 } from 'uuidv7';
import type { AssistantAttemptPlan } from '../../src/app/op-log/persistence/assistant-journal.types';
import type { KrPreparedDecision } from './kr-document';
import type { KrLine, KrLinks, KrWirePair } from './kr-host-protocol';
import {
  ATTESTATION_DOMAIN,
  FACT,
  NS,
  OUTCOME,
  fitsRecord,
  jcs,
  sha256,
} from './kr-format';
import type {
  AssistantMeasurementConsent,
  AssistantMeasurementRequest,
} from './measurement-package';

export interface KrAttestation {
  readonly signerId: string;
  // Only the closed pair use case calls this Main-owned key port.
  sign(payload: Buffer): string | undefined;
}

export const prepareKrFact = (
  { attemptId, proposalId, approvedValue, krRef }: AssistantMeasurementRequest,
  at: number,
): KrFact | undefined => {
  // The decision's ver and at reserve the exact immutable fact. The first
  // offered supplies krRef. Neither local clock nor a retry is needed to rebuild it.
  const factKey = FACT + attemptId;
  const outcomeKey = OUTCOME + attemptId;
  const bytes = jcs({
    kind: 'assistant-kr-value',
    v: 2,
    ver: attemptId,
    at,
    krKey: krRef,
    value: approvedValue,
    proposalId,
    outcomeKey,
  });
  return fitsRecord(bytes) ? { factKey, outcomeKey, bytes } : undefined;
};

export interface KrFact {
  readonly factKey: string;
  readonly outcomeKey: string;
  readonly bytes: string;
}

export const reserveKrPair = (fact: KrFact): KrReservation => {
  return {
    fact: { entityId: NS + fact.factKey, opId: uuidv7() },
    outcome: { entityId: NS + fact.outcomeKey, opId: uuidv7() },
  };
};

export type KrReservation = Pick<AssistantAttemptPlan, 'fact' | 'outcome'>;

export const prepareKrPlan = (
  line: KrLine,
  executorId: string,
  request: AssistantMeasurementRequest,
  consent: AssistantMeasurementConsent,
  preparedDigest: string,
  links: KrLinks,
  reservation: KrReservation,
): AssistantAttemptPlan => {
  return {
    lineId: line.lineId,
    profileId: line.profileId,
    generation: line.generation,
    proposalId: request.proposalId,
    attemptId: request.attemptId,
    clientId: links.clientId,
    executorId,
    consentAtUtc: consent.atUtc,
    consentDigest: sha256(jcs({ line, consent, preparedDigest })),
    offered: { entityId: links.offered.entityId, opId: links.offered.opId },
    decision: { entityId: links.decision.entityId, opId: links.decision.opId },
    ...reservation,
  };
};

const makeOp = (
  { entityId, opId }: AssistantAttemptPlan['fact'],
  data: string,
  clientId: string,
  schemaVersion: number,
  timestamp: number,
): KrWirePair['fact'] => ({
  id: opId,
  actionType: '[Plugin] Upsert User Data',
  opType: 'UPD',
  entityType: 'PLUGIN_USER_DATA',
  entityId,
  entityIds: [entityId],
  payload: {
    actionPayload: { pluginUserData: { id: entityId, data } },
    entityChanges: [],
  },
  clientId,
  schemaVersion,
  timestamp,
  vectorClock: {},
});

type OutcomePlan = Pick<
  AssistantAttemptPlan,
  'attemptId' | 'proposalId' | 'consentDigest' | 'consentAtUtc'
> &
  KrReservation;

const outcomeParts = (
  line: KrLine,
  signerId: string,
  plan: OutcomePlan,
  decision: KrPreparedDecision,
  fact: KrFact,
  at: number,
): { body: Record<string, unknown>; payload: Record<string, unknown> } => {
  const commitPreparedAtUtc = new Date(at).toISOString();
  const outcomeBody = {
    kind: 'assistant-outcome',
    v: 2,
    ver: plan.attemptId,
    at,
    status: 'applied',
    proposalId: plan.proposalId,
    attemptId: plan.attemptId,
    offeredKey: decision.offered.key,
    decisionKey: decision.decision.key,
    factKey: fact.factKey,
    outcomeKey: fact.outcomeKey,
  };
  const payload = {
    format: 1,
    scope: line,
    signerId,
    proposalId: plan.proposalId,
    attemptId: plan.attemptId,
    consentDigest: plan.consentDigest,
    consentAtUtc: plan.consentAtUtc,
    commitPreparedAtUtc,
    offeredDigest: sha256(decision.offered.value),
    decisionDigest: sha256(decision.decision.value),
    factOpId: plan.fact.opId,
    outcomeOpId: plan.outcome.opId,
    factKey: fact.factKey,
    factVer: plan.attemptId,
    factValueDigest: sha256(fact.bytes),
    outcomeKey: fact.outcomeKey,
    outcomeVer: plan.attemptId,
    outcomeBodyDigest: sha256(jcs(outcomeBody)),
  };
  return { body: outcomeBody, payload };
};

export const canPrepareKrOutcome = (
  line: KrLine,
  signerId: string,
  request: AssistantMeasurementRequest,
  decision: KrPreparedDecision,
  fact: KrFact,
  reservation: KrReservation,
  at: number,
): boolean => {
  const { body, payload } = outcomeParts(
    line,
    signerId,
    {
      attemptId: request.attemptId,
      proposalId: request.proposalId,
      consentAtUtc: new Date(at).toISOString(),
      consentDigest: '0'.repeat(64),
      ...reservation,
    },
    decision,
    fact,
    at,
  );
  // A fixed-width Ed25519 signature has 88 characters when encoded in base64.
  return fitsRecord(
    jcs({ ...body, attestation: { payload, signature: 'A'.repeat(88) } }),
  );
};

export const prepareKrPair = (
  line: KrLine,
  key: KrAttestation,
  plan: AssistantAttemptPlan,
  schemaVersion: number,
  decision: KrPreparedDecision,
  fact: KrFact,
): KrWirePair | undefined => {
  const at = Date.now();
  const { body, payload } = outcomeParts(line, key.signerId, plan, decision, fact, at);
  const signature = key.sign(Buffer.from(ATTESTATION_DOMAIN + jcs(payload)));
  if (!signature || Buffer.from(signature, 'base64').byteLength !== 64) return undefined;
  const outcome = jcs({ ...body, attestation: { payload, signature } });
  if (!fitsRecord(outcome)) return undefined;
  return {
    fact: makeOp(plan.fact, fact.bytes, plan.clientId, schemaVersion, at),
    outcome: makeOp(plan.outcome, outcome, plan.clientId, schemaVersion, at),
  };
};
