import type { RequestKrDocument } from './kr-document';
import { isKrRef, isUuid, readRecord } from './kr-format';
import type { KrHostChannel } from './kr-host-channel';
import type { KrRecoveryAttempt } from './kr-host-protocol';
import type { AssistantRecoveredMeasurement } from './measurement-model';

type RecoveryDetail = Pick<AssistantRecoveredMeasurement, 'decidedAt' | 'proposedValue'>;

const recoveryDetail = (
  offer: Record<string, unknown>,
  decision: Record<string, unknown>,
): (RecoveryDetail & { attemptId: string }) | undefined => {
  const { ver: attemptId, at: decidedAt } = decision;
  const { value: proposedValue } = offer;
  if (
    !isUuid(attemptId) ||
    typeof decidedAt !== 'number' ||
    !Number.isSafeInteger(decidedAt) ||
    Math.abs(decidedAt) > 8.64e15 ||
    typeof proposedValue !== 'number' ||
    !Number.isFinite(proposedValue)
  )
    return undefined;
  return { attemptId, decidedAt, proposedValue };
};

export const readKrMeasurementReceipts = async (
  krRef: string,
  host: KrHostChannel,
  document: RequestKrDocument,
  allowJournal: Set<string>,
  isLive: () => boolean,
): Promise<AssistantRecoveredMeasurement[] | undefined> => {
  if (!isLive() || !isKrRef(krRef)) return undefined;
  const candidates = await host.request({ operation: 'recoveryCandidates', krRef });
  if (!candidates || !isLive()) return undefined;
  const snapshot = await document({ operation: 'kr-read-measurement-snapshot', krRef });
  if (!snapshot || !isLive()) return undefined;
  const attempts: KrRecoveryAttempt[] = [];
  const details = new Map<string, RecoveryDetail>();
  for (const proposalId of candidates.proposalIds) {
    if (!isUuid(proposalId) || !isLive()) return undefined;
    allowJournal.add(proposalId);
    const proposal = await document({
      operation: 'kr-read-proposal',
      proposalId,
    }).finally(() => allowJournal.delete(proposalId));
    if (!proposal || proposal.proposalId !== proposalId) return undefined;
    const { offered, decision } = proposal;
    const offer = readRecord(offered.value);
    if (offer?.['krRef'] !== krRef) return undefined;
    if (!decision) continue;
    const record = readRecord(decision.value);
    if (record?.['status'] !== 'approved') continue;
    const detail = recoveryDetail(offer, record);
    if (!detail || details.has(detail.attemptId)) return undefined;
    const { attemptId, decidedAt, proposedValue } = detail;
    attempts.push({ proposalId, attemptId, offered, decision });
    details.set(attemptId, { decidedAt, proposedValue });
  }
  const results = await host.request({
    operation: 'recover',
    id: candidates.id,
    target: { krRef, snapshot },
    attempts,
  });
  if (!results || !isLive() || results.length !== attempts.length) return undefined;
  const byId = new Map(results.map((result) => [result.attemptId, result]));
  const receipts: AssistantRecoveredMeasurement[] = [];
  for (const { proposalId, attemptId } of attempts) {
    const result = byId.get(attemptId);
    const detail = details.get(attemptId);
    if (!result || !detail) return undefined;
    receipts.push({
      ...detail,
      proposalId,
      attemptId,
      status: result.state,
      ...(result.state === 'committed' && {
        local: { fact: result.fact, outcome: result.outcome },
      }),
    });
  }
  return receipts;
};
