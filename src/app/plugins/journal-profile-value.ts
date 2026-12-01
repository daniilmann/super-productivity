import { MAX_PLUGIN_DATA_SIZE } from './plugin-persistence.model';

export const JOURNAL_PLUGIN_ID = 'sp-telos';
const UUID = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const encoder = new TextEncoder();

export const isJournalUuid = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);

const hasUuidKey = (value: unknown, prefix: string): value is string =>
  typeof value === 'string' &&
  value.startsWith(prefix) &&
  isJournalUuid(value.slice(prefix.length));

export const isJournalKey = (value: unknown): value is string =>
  hasUuidKey(value, 'journal-entry:');

export const assertOrdinaryPluginWrite = (
  pluginId: string,
  key: string | undefined,
): void => {
  if (pluginId === JOURNAL_PLUGIN_ID && isJournalKey(key)) {
    throw new Error('Journal entries require the journal capture API');
  }
};

const isJournalLink = (value: unknown): value is string =>
  hasUuidKey(value, 'annual-goal:') ||
  hasUuidKey(value, 'objective:') ||
  (typeof value === 'string' &&
    value.startsWith('task:') &&
    value.length > 'task:'.length);

const isRecordTime = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  Math.abs(value) <= 8_640_000_000_000_000;

type JournalValue =
  | { at: number; deleted: true; v: 2; ver: string }
  | {
      at: number;
      createdAt: number;
      kind: 'journal-entry';
      link?: string;
      text: string;
      v: 2;
      ver: string;
    };

// Return the validated fields in canonical JSON order.
export const parseJournalValue = (
  raw: string,
  version?: string,
): JournalValue | undefined => {
  if (
    typeof raw !== 'string' ||
    raw.length > MAX_PLUGIN_DATA_SIZE ||
    encoder.encode(raw).byteLength > MAX_PLUGIN_DATA_SIZE
  ) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return undefined;

  const { at, v, ver, ...body } = parsed as Record<string, unknown>;
  if (
    v !== 2 ||
    !isRecordTime(at) ||
    !isJournalUuid(ver) ||
    (version !== undefined && ver !== version)
  )
    return undefined;

  const fieldCount = Object.keys(body).length;
  if (body.deleted === true && fieldCount === 1) return { at, deleted: true, v, ver };

  const { createdAt, kind, link, text } = body;
  if (
    kind !== 'journal-entry' ||
    !isRecordTime(createdAt) ||
    typeof text !== 'string' ||
    !text.trim()
  ) {
    return undefined;
  }
  if (fieldCount === 3) return { at, createdAt, kind, text, v, ver };
  if (fieldCount === 4 && isJournalLink(link))
    return { at, createdAt, kind, link, text, v, ver };
  return undefined;
};

export const readJournalWipeVersion = (raw: string | undefined): string | null => {
  if (
    raw === undefined ||
    raw.length > MAX_PLUGIN_DATA_SIZE ||
    encoder.encode(raw).byteLength > MAX_PLUGIN_DATA_SIZE
  )
    return null;
  try {
    const record: unknown = JSON.parse(raw);
    if (typeof record !== 'object' || record === null || Array.isArray(record))
      return null;
    const { v, at, ver, ...body } = record as Record<string, unknown>;
    return (v === 1 || v === 2) &&
      isRecordTime(at) &&
      isJournalUuid(ver) &&
      Object.keys(body).length === 0
      ? ver
      : null;
  } catch {
    return null;
  }
};
