import type { AssistantOfferedMeasurement } from './dialogue-api';
import type {
  KrDecisionInput,
  KrOffer,
  KrPreparedDecision,
  KrProposal,
} from './kr-document';
import {
  DECISION,
  OFFERED,
  isUuid,
  jcs,
  readRecord,
  sameRecord,
  sha256,
} from './kr-format';
import type { KrLine } from './kr-host-protocol';
import type { AssistantMeasurementSnapshot } from './measurement-package';

export const sameSnapshot = (
  expected: AssistantMeasurementSnapshot,
  actual: AssistantMeasurementSnapshot | undefined,
): boolean => expected.bytes === actual?.bytes && expected.wipeBytes === actual.wipeBytes;

export const offeredId = (lineId: string, offer: AssistantOfferedMeasurement): string => {
  const {
    turnId,
    krRef,
    quoteRef: { start, end },
  } = offer;
  const digest = Buffer.from(
    sha256(jcs(['telos-assistant-offered', lineId, turnId, krRef, start, end])),
    'hex',
  );
  digest[6] = (digest[6] & 15) | 128;
  digest[8] = (digest[8] & 63) | 128;
  const hex = digest.subarray(0, 16).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
};

export const exactOffered = (
  line: KrLine,
  proposalId: string,
  origin: AssistantOfferedMeasurement,
  offered: KrOffer['offered'],
): boolean => {
  const { turnId, krRef, quoteRef, value, agent } = origin;
  const record = readRecord(offered.value);
  const at = record?.['at'];
  const ver = record?.['ver'];
  return (
    offered.key === OFFERED + proposalId &&
    isUuid(ver) &&
    typeof at === 'number' &&
    Number.isSafeInteger(at) &&
    offered.value ===
      jcs({
        turnId,
        krRef,
        quoteRef,
        value,
        agent,
        kind: 'offered',
        v: 2,
        ver,
        at,
        proposalId,
        lineId: line.lineId,
      })
  );
};

export const validPreparedDecision = (
  line: KrLine,
  prepared: KrPreparedDecision,
  current: KrProposal,
  input: KrDecisionInput,
): boolean => {
  const { proposalId, status, ver, at } = input;
  const previous = current.decision && readRecord(current.decision.value);
  const previousVer = previous?.['ver'];
  const offeredVer = readRecord(current.offered.value)?.['ver'];
  return (
    prepared.proposalId === proposalId &&
    sameRecord(prepared.offered, current.offered) &&
    sameRecord(prepared.previousDecision, current.decision) &&
    (!current.decision ||
      (isUuid(previousVer) &&
        previous?.['status'] === 'deferred' &&
        status !== 'deferred')) &&
    prepared.decision.key ===
      DECISION + (isUuid(previousVer) ? previousVer : proposalId) &&
    (input.status === 'approved'
      ? sameSnapshot(input.snapshot, prepared.snapshot)
      : prepared.snapshot === undefined) &&
    prepared.decision.value ===
      jcs({
        kind: 'decision',
        v: 2,
        ver,
        at,
        status,
        ...(input.status === 'approved' && { approvedValue: input.approvedValue }),
        proposalId,
        lineId: line.lineId,
        offeredVer,
        ...(previousVer !== undefined && { previousDecisionVer: previousVer }),
      })
  );
};
