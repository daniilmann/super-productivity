import type { SyncOperation } from '../op-log/sync-providers/provider.interface';
import { isUuid } from './assistant-kr-journal-projection';
import type { KrWireRow } from './assistant-kr-contiguous-read';
import type {
  KrHostObservation,
  KrInitialStock,
  KrLiveCut,
  KrPosition,
  KrReadbackLine,
  KrStockValue,
} from './assistant-kr-readback-ports';
import { sha256 } from './save-confirmation/receipt-store';

const utf8 = new TextEncoder();
const unicode = new TextDecoder('utf-8', { ignoreBOM: true });
const hex = /^[0-9a-f]{64}$/;

export const isKrObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const krUtf8 = (value: string): Uint8Array<ArrayBuffer> => {
  const bytes = utf8.encode(value);
  if (unicode.decode(bytes) !== value) throw new Error('Invalid Unicode');
  return bytes;
};

// RFC 8785. Assemble the object directly: JSON.stringify would reorder integer keys.
const jcs = (value: unknown): string => {
  if (typeof value === 'string') {
    krUtf8(value);
    return JSON.stringify(value);
  }
  if (value === null || typeof value === 'boolean' || Number.isFinite(value))
    return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + Array.from(value, jcs).join(',') + ']';
  if (!isKrObject(value)) throw new Error('Invalid JSON value');
  return (
    '{' +
    Object.keys(value)
      .sort()
      .map((key) => jcs(key) + ':' + jcs(value[key]))
      .join(',') +
    '}'
  );
};

export const digestKrText = (value: string): Promise<string> => sha256(krUtf8(value));

const stockOptionals = new Set([
  'entityId',
  'entityIds',
  'syncImportReason',
  'repairBaseServerSeq',
]);

/** Stock HTTP ServerOperation.op; serverSeq and receivedAt are outside this object. */
export const canonicalKrWire = (op: SyncOperation): string =>
  jcs(
    Object.fromEntries(
      Object.entries(op).filter(
        ([key, value]) => value !== undefined || !stockOptionals.has(key),
      ),
    ),
  );

export const krWirePosition = async ({
  serverSeq,
  op,
}: KrWireRow): Promise<KrPosition> => ({
  serverSeq,
  opId: op.id,
  wireDigest: await digestKrText(canonicalKrWire(op)),
});

export const krReadbackLine = ({
  lineId,
  httpsOrigin,
  accountId,
}: KrReadbackLine): KrReadbackLine => ({ lineId, httpsOrigin, accountId });

export const sameKrReadbackLine = (a: KrReadbackLine, b: KrReadbackLine): boolean =>
  a.lineId === b.lineId && a.accountId === b.accountId && a.httpsOrigin === b.httpsOrigin;

const exactPosition = ({ serverSeq, opId, wireDigest }: KrPosition): KrPosition => ({
  serverSeq,
  opId,
  wireDigest,
});

export const sameKrPosition = (a: KrPosition, b: KrPosition): boolean =>
  a.serverSeq === b.serverSeq && a.opId === b.opId && a.wireDigest === b.wireDigest;

export const verifyKrInitialStock = async (
  expected: KrInitialStock | undefined,
  line: KrReadbackLine,
  position: KrPosition,
  values: readonly KrStockValue[],
): Promise<boolean> => {
  if (
    !expected ||
    position.serverSeq !== 1 ||
    !isUuid(position.opId) ||
    !hex.test(position.wireDigest)
  )
    return false;
  const { anchor } = expected;
  if (
    anchor.format !== 1 ||
    !sameKrReadbackLine(anchor.line, line) ||
    !sameKrPosition(anchor.source, position)
  )
    return false;
  const rows = expected.kind === 'clean-pairing' ? [] : [...expected.rows];
  if (rows.length !== values.length) return false;
  const actual = new Map(values.map((value) => [value.key, value]));
  for (const row of rows) {
    const value = actual.get(row.key);
    if (
      !value ||
      row.wrapperDigest !== value.wrapperDigest ||
      row.valueDigest !== (await digestKrText(value.bytes))
    )
      return false;
    actual.delete(row.key);
  }
  rows.sort((a, b) => (a.key < b.key ? -1 : Number(a.key > b.key)));
  return (
    (await digestKrText(
      jcs([
        'planner.assistant-kr.stock.v1',
        krReadbackLine(line),
        exactPosition(position),
        rows,
      ]),
    )) === anchor.stockDigest
  );
};

/** The SQL row supplies only the cut coordinates. All digest evidence comes from C1. */
export const bindKrLiveCut = async (
  observation: KrHostObservation,
  sqlRow: Pick<KrPosition, 'serverSeq' | 'opId'>,
): Promise<KrLiveCut | undefined> => {
  const { readback } = observation;
  if (!Number.isSafeInteger(sqlRow.serverSeq) || sqlRow.serverSeq < 1) return undefined;
  const cut = readback.operations.at(sqlRow.serverSeq - 1);
  const head = readback.operations.at(readback.head - 1);
  if (
    cut?.serverSeq !== sqlRow.serverSeq ||
    cut.opId !== sqlRow.opId ||
    head?.serverSeq !== readback.head
  )
    return undefined;
  if (!(await observation.refreshHead()) || !observation.isCurrent()) return undefined;
  return {
    cut: exactPosition(cut),
    initial: observation.initial,
    observedHead: exactPosition(head),
    readback,
  };
};
