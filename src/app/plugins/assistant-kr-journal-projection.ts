import type { KrWirePair } from '../../../electron/assistant-exchange/kr-host-protocol';
import { ActionType, OpType } from '../op-log/core/operation.types';
import type { AssistantPluginOperation } from '../op-log/persistence/assistant-journal.types';
import type { KrRecord } from '../../../electron/assistant-exchange/kr-document';
import { decodePersistedGzipBytes, SENTINEL } from './util/plugin-data-codec';

const OFFERED = 'assistant-offered:';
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

const readJournalHead = (bytes: string): { ver: string; status?: string } | undefined => {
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

export const readKrJournal = async (
  proposalId: string,
  rawByKey: (key: string) => string | undefined,
  isLive: () => boolean,
): Promise<KrRecord[] | undefined> => {
  const records: KrRecord[] = [];
  let key = OFFERED + proposalId;
  let slot = proposalId;
  const seen = new Set([key]);
  for (;;) {
    const raw = rawByKey(key);
    if (raw === undefined) break;
    const value = await decodeExact(raw);
    const record = readJournalHead(value);
    if (!isLive() || !record) return undefined;
    records.push({ key, value });
    if (records.length > 1 && record.status !== 'deferred') break;
    if (records.length > 1) slot = record.ver;
    key = DECISION + slot;
    if (seen.has(key)) return undefined;
    seen.add(key);
  }
  return records;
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
