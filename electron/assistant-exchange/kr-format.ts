import { createHash } from 'node:crypto';
import type { KrRecord } from './kr-document';

export const TELOS_RECORD_LIMIT = 256 * 1024;
export const WIPE_KEY = 'meta:wipe';
export const NS = 'sp-telos:';
export const OFFERED = 'assistant-offered:';
export const DECISION = 'assistant-decision:';
export const FACT = 'assistant-kr-value:';
export const OUTCOME = 'assistant-outcome:';
export const ATTESTATION_DOMAIN = 'planner.assistant-kr.outcome.v1\0';

export const isKrRef = (value: string): boolean =>
  value.startsWith('kr:') && isUuid(value.slice(3));

export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );

export const fitsRecord = (value: string): boolean =>
  Buffer.byteLength(value) <= TELOS_RECORD_LIMIT;

export const sha256 = (bytes: string | Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const readRecord = (bytes: string): Record<string, unknown> | undefined => {
  if (!fitsRecord(bytes)) return undefined;
  try {
    const record: unknown = JSON.parse(bytes);
    return isRecord(record) ? record : undefined;
  } catch {
    return undefined;
  }
};

// RFC 8785 sorts property names by UTF-16 code units, including integer-like names.
export const jcs = (value: unknown): string => {
  if (typeof value === 'string' && Buffer.from(value).toString('utf8') !== value) {
    throw new Error('Invalid Unicode in assistant record');
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Invalid number in assistant record');
  }
  if (value === null || ['boolean', 'number', 'string'].includes(typeof value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(jcs).join(',') + ']';
  if (!isRecord(value)) throw new Error('Invalid assistant record');
  return (
    '{' +
    Object.keys(value)
      .sort()
      .map((key) => jcs(key) + ':' + jcs(value[key]))
      .join(',') +
    '}'
  );
};

export const sameRecord = (left?: KrRecord, right?: KrRecord): boolean =>
  left?.key === right?.key && left?.value === right?.value;
