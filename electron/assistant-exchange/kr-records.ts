import type { AssistantOfferedMeasurement } from './dialogue-api';
import type { KrOffer, KrPreparedDecision } from './kr-document';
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
import type {
  AssistantMeasurementRequest,
  AssistantMeasurementSnapshot,
} from './measurement-package';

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

export const validApprovedDecision = (
  line: KrLine,
  prepared: KrPreparedDecision,
  offered: KrOffer,
  request: AssistantMeasurementRequest,
  at: number,
): boolean => {
  const previous =
    prepared.previousDecision && readRecord(prepared.previousDecision.value);
  const ver = previous?.['ver'];
  const previousVer = isUuid(ver) ? ver : undefined;
  const offeredVer = readRecord(offered.offered.value)?.['ver'];
  return (
    prepared.proposalId === request.proposalId &&
    sameRecord(prepared.offered, offered.offered) &&
    sameSnapshot(request.snapshot, prepared.snapshot) &&
    (!prepared.previousDecision ||
      (previousVer !== undefined && previous?.['status'] === 'deferred')) &&
    prepared.decision.key === DECISION + (previousVer ?? request.proposalId) &&
    prepared.decision.value ===
      jcs({
        kind: 'decision',
        v: 2,
        ver: request.attemptId,
        at,
        status: 'approved',
        approvedValue: request.approvedValue,
        proposalId: request.proposalId,
        lineId: line.lineId,
        offeredVer,
        ...(previousVer !== undefined && { previousDecisionVer: previousVer }),
      })
  );
};
