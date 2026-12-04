import type { KrProposal, KrRecord } from './kr-document';
import { DECISION, WIPE_KEY, isUuid, readRecord } from './kr-format';
import type { KrHostChannel } from './kr-host-channel';
import type { AssistantMeasurementSnapshot } from './measurement-model';

export interface VerifiedJournal {
  onStock: (record: KrRecord, operationId?: string) => boolean;
  canOpen: (proposal: KrProposal) => boolean;
}

export const readVerifiedJournal = async (
  snapshot: AssistantMeasurementSnapshot,
  host: KrHostChannel,
): Promise<VerifiedJournal | undefined> => {
  const observation = await host.request({ operation: 'observe' });
  if (!observation) return undefined;
  const wire = new Map<string, { bytes: string; operationId: string | undefined }>();
  const touched = new Set<string>();
  const apply = (key: string, value: string | undefined, operationId?: string): void => {
    touched.add(key);
    if (key === WIPE_KEY) wire.clear();
    if (value === undefined) wire.delete(key);
    else wire.set(key, { bytes: value, operationId });
  };
  for (const operation of observation.readback.operations) {
    if (operation.kind === 'initial-import') {
      for (const { key, bytes } of operation.values) apply(key, bytes);
    } else {
      for (const change of operation.changes) {
        if (change.kind === 'put')
          apply(change.value.key, change.value.bytes, operation.opId);
        else apply(change.key, undefined);
      }
    }
  }
  const current = new Map(observation.current.map(({ key, bytes }) => [key, bytes]));
  if (
    current.get(WIPE_KEY) !== snapshot.wipeBytes ||
    wire.get(WIPE_KEY)?.bytes !== snapshot.wipeBytes ||
    (await host.request({
      operation: 'checkObservation',
      observationId: observation.observationId,
    })) !== true
  )
    return undefined;
  return {
    onStock: ({ key, value }, operationId): boolean => {
      const record = wire.get(key);
      return (
        current.get(key) === value &&
        record?.bytes === value &&
        (operationId === undefined || record.operationId === operationId)
      );
    },
    // A repaired projection can omit a successor already seen in stock history.
    canOpen: ({ proposalId, offered, decision }: KrProposal): boolean => {
      const next = decision ? readRecord(decision.value)?.['ver'] : proposalId;
      if (!isUuid(next)) return false;
      const slot = DECISION + next;
      return (
        !touched.has(slot) &&
        !current.has(slot) &&
        [offered, ...(decision ? [decision] : [])].every(
          ({ key, value }) =>
            current.get(key) === value &&
            (!touched.has(key) || wire.get(key)?.bytes === value),
        )
      );
    },
  };
};
