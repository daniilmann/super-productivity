import type { RequestKrDocument } from './kr-document';
import { isKrRef, isUuid, readRecord } from './kr-format';
import type { KrHostChannel } from './kr-host-channel';
import type { AssistantMeasurementReceipt } from './measurement-model';

export const readKrMeasurementReceipts = async (
  krRef: string,
  host: KrHostChannel,
  document: RequestKrDocument,
  allowJournal: Set<string>,
  isLive: () => boolean,
): Promise<AssistantMeasurementReceipt[] | undefined> => {
  if (!isLive() || !isKrRef(krRef)) return undefined;
  const candidates = await host.request({ operation: 'recoveryCandidates', krRef });
  if (!candidates || !isLive()) return undefined;
  const receipts: AssistantMeasurementReceipt[] = [];
  for (const proposalId of candidates) {
    if (!isUuid(proposalId) || !isLive()) return undefined;
    allowJournal.add(proposalId);
    const proposal = await document({
      operation: 'kr-read-proposal',
      proposalId,
    }).finally(() => allowJournal.delete(proposalId));
    if (!proposal || proposal.proposalId !== proposalId) return undefined;
    const { offered, decision } = proposal;
    if (readRecord(offered.value)?.['krRef'] !== krRef) return undefined;
    if (!decision) continue;
    const record = readRecord(decision.value);
    if (record?.['status'] !== 'approved') continue;
    const attemptId = record['ver'];
    if (!isUuid(attemptId)) return undefined;
    const result = await host.request({
      operation: 'recover',
      krRef,
      proposalId,
      attemptId,
      offered,
      decision,
    });
    if (!isLive()) return undefined;
    receipts.push(
      result?.attemptId === attemptId && result.state === 'committed'
        ? {
            proposalId,
            attemptId,
            status: 'committed',
            local: { fact: result.fact, outcome: result.outcome },
          }
        : {
            proposalId,
            attemptId,
            status:
              result?.attemptId === attemptId && result.state === 'failed'
                ? 'failed'
                : 'unknown',
          },
    );
  }
  return receipts;
};
