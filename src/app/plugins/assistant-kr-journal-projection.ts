import type { AssistantMeasurementSnapshot } from '../../../electron/assistant-exchange/measurement-package';
import type {
  KrAppend,
  KrTarget,
  KrWirePair,
} from '../../../electron/assistant-exchange/kr-host-protocol';
import { ActionType, OpType } from '../op-log/core/operation.types';
import type { AssistantPluginOperation } from '../op-log/persistence/assistant-journal.types';
import type { KrRecord } from '../../../electron/assistant-exchange/kr-document';
import { MAX_PLUGIN_DATA_SIZE } from './plugin-persistence.model';
import {
  decodePersistedGzipBytes,
  encodeForPersist,
  SENTINEL,
} from './util/plugin-data-codec';

export const OFFERED = 'assistant-offered:';
const DECISION = 'assistant-decision:';
export const WIPE = 'meta:wipe';
export const isUuid = (id: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
export const isKrKey = (key: string): boolean =>
  key.startsWith('kr:') && isUuid(key.slice(3));
export const isJournalKey = (key: string): boolean =>
  [OFFERED, DECISION].some(
    (prefix) => key.startsWith(prefix) && isUuid(key.slice(prefix.length)),
  );

export const readJournalHead = (
  bytes: string,
): { ver: string; status?: string } | undefined => {
  const value: unknown = JSON.parse(bytes);
  if (
    !value ||
    typeof value !== 'object' ||
    !('ver' in value) ||
    typeof value.ver !== 'string' ||
    !isUuid(value.ver)
  ) {
    return undefined;
  }
  return {
    ver: value.ver,
    status:
      'status' in value && typeof value.status === 'string' ? value.status : undefined,
  };
};

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const decodeExact = async (raw: string): Promise<string> =>
  raw.startsWith(SENTINEL) ? utf8.decode(await decodePersistedGzipBytes(raw)) : raw;

export const prepareKrJournalAppend = async (
  { insert, parents }: KrAppend,
  before: string | undefined,
): Promise<string | undefined> => {
  if (
    !isJournalKey(insert.key) ||
    new Blob([insert.value]).size > MAX_PLUGIN_DATA_SIZE ||
    parents.length > 2 ||
    parents.some(({ key }) => !isJournalKey(key)) ||
    (before !== undefined && (await decodeExact(before)) !== insert.value)
  ) {
    return undefined;
  }
  return before ?? encodeForPersist(insert.value);
};

export const readKrSnapshot = async (
  krRef: string,
  rawByKey: (key: string) => string | undefined,
  isCurrent: (exact: ReadonlyMap<string, string | undefined>) => boolean,
): Promise<AssistantMeasurementSnapshot | undefined> => {
  if (!isKrKey(krRef)) return undefined;
  const raw = rawByKey(krRef);
  const wipe = rawByKey(WIPE);
  if (raw === undefined) return undefined;
  const [bytes, wipeBytes] = await Promise.all([
    decodeExact(raw),
    wipe === undefined ? undefined : decodeExact(wipe),
  ]);
  const exact = new Map([
    [krRef, raw],
    [WIPE, wipe],
  ]);
  return isCurrent(exact) ? { bytes, wipeBytes } : undefined;
};

export const readExactKrProjection = async (
  target: KrTarget | undefined,
  records: readonly KrRecord[],
  rawByKey: (key: string) => string | undefined,
): Promise<ReadonlyMap<string, string | undefined> | undefined> => {
  const exact = new Map<string, string | undefined>();
  const matches = async (key: string, value?: string): Promise<boolean> => {
    const raw = rawByKey(key);
    exact.set(key, raw);
    return (raw === undefined ? undefined : await decodeExact(raw)) === value;
  };
  if (
    target &&
    (!isKrKey(target.krRef) ||
      !(await matches(target.krRef, target.snapshot.bytes)) ||
      !(await matches(WIPE, target.snapshot.wipeBytes)))
  )
    return undefined;
  for (const { key, value } of records) {
    if (!isJournalKey(key) || !(await matches(key, value))) return undefined;
  }
  return exact;
};

export const readKrJournal = async (
  proposalId: string,
  rawByKey: (key: string) => string | undefined,
  isCurrent: (exact: ReadonlyMap<string, string | undefined>) => boolean,
): Promise<KrRecord[] | undefined> => {
  if (!isUuid(proposalId)) return undefined;
  const records: KrRecord[] = [];
  const inspected = new Map<string, string | undefined>();
  let key = OFFERED + proposalId;
  let slot = proposalId;
  const seen = new Set([key]);
  for (;;) {
    const raw = rawByKey(key);
    inspected.set(key, raw);
    if (raw === undefined) break;
    const value = await decodeExact(raw);
    const record = readJournalHead(value);
    if (!isCurrent(inspected) || !record) return undefined;
    records.push({ key, value });
    if (records.length > 1 && record.status !== 'deferred') break;
    if (records.length > 1) slot = record.ver;
    key = DECISION + slot;
    if (seen.has(key)) return undefined;
    seen.add(key);
  }
  return isCurrent(inspected) ? records : undefined;
};

export const readKrProposalIds = async (
  krRef: string,
  lineId: string,
  offered: readonly { key: string; raw: string }[],
  isLive: () => boolean,
): Promise<string[] | undefined> => {
  const ids: string[] = [];
  for (const { key, raw } of offered) {
    if (!isLive()) return undefined;
    const proposalId = key.slice(OFFERED.length);
    if (!isUuid(proposalId)) continue;
    const value: unknown = JSON.parse(await decodeExact(raw));
    if (
      value &&
      typeof value === 'object' &&
      'kind' in value &&
      value.kind === 'offered' &&
      'krRef' in value &&
      value.krRef === krRef &&
      'lineId' in value &&
      value.lineId === lineId &&
      'proposalId' in value &&
      value.proposalId === proposalId
    )
      ids.push(proposalId);
  }
  return isLive() ? ids : undefined;
};

const isPluginUpsert = (actionType: unknown, opType: unknown): boolean =>
  actionType === ActionType.PLUGIN_UPSERT_USER_DATA && opType === OpType.Update;

export const localOperation = ({
  actionType,
  opType,
  ...op
}: KrWirePair['fact']): AssistantPluginOperation | undefined =>
  isPluginUpsert(actionType, opType)
    ? { ...op, actionType: ActionType.PLUGIN_UPSERT_USER_DATA, opType: OpType.Update }
    : undefined;
