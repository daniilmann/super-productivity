import type {
  KrPosition,
  KrReadbackLine,
  KrSnapshotAnchor,
  KrStockDescriptor,
} from '../../src/app/plugins/assistant-kr-readback-ports';
import {
  KR_CAPTURE_FORMAT,
  KR_CAPTURE_MAX_BYTES,
  KR_CAPTURE_MAX_ROWS,
} from './kr-capture-protocol';
import type {
  KrArchiveIdentity,
  KrCapturedChange,
  KrCapturedRow,
  KrWireCapture,
} from './kr-capture-protocol';
import {
  DECISION,
  FACT,
  isRecord,
  isUuid,
  jcs,
  OFFERED,
  OUTCOME,
  sha256,
  WIPE_KEY,
} from './kr-format';
import { sameKrPosition } from './kr-live-cut';
import type { KrLine } from './kr-host-protocol';

const digest = /^[a-f0-9]{64}$/;
const fields = new Set([
  'id',
  'clientId',
  'actionType',
  'opType',
  'entityType',
  'entityId',
  'entityIds',
  'payload',
  'vectorClock',
  'timestamp',
  'schemaVersion',
  'isPayloadEncrypted',
  'syncImportReason',
  'repairBaseServerSeq',
]);
const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && digest.test(value);

export const captureLine = ({
  lineId,
  httpsOrigin,
  accountId,
}: KrLine): KrReadbackLine => ({
  lineId,
  httpsOrigin,
  accountId,
});

export const captureIdentity = ({
  scope,
  registryRevision,
  registryDigest,
  authorityUntil,
}: KrArchiveIdentity): KrArchiveIdentity => ({
  scope,
  registryRevision,
  registryDigest,
  authorityUntil,
});

export const isCaptureIdentity = (
  value: Record<string, unknown>,
): value is Record<string, unknown> & KrArchiveIdentity => {
  const { scope, registryRevision, registryDigest, authorityUntil } = value;
  return (
    isRecord(scope) &&
    Object.keys(scope).length === 5 &&
    [scope.lineId, scope.accountId, scope.httpsOrigin, scope.profileId].every(
      (part) => typeof part === 'string' && !!part && part.length <= 2048,
    ) &&
    Number.isSafeInteger(scope.generation) &&
    typeof registryRevision === 'string' &&
    !!registryRevision &&
    registryRevision.length <= 256 &&
    Number.isSafeInteger(authorityUntil) &&
    isDigest(registryDigest)
  );
};

export const isCapturePosition = (value: unknown): value is KrPosition =>
  isRecord(value) &&
  Object.keys(value).length === 3 &&
  typeof value.serverSeq === 'number' &&
  Number.isSafeInteger(value.serverSeq) &&
  value.serverSeq > 0 &&
  value.serverSeq <= KR_CAPTURE_MAX_ROWS &&
  isUuid(value.opId) &&
  isDigest(value.wireDigest);

const isStockKey = (key: unknown): key is string =>
  typeof key === 'string' &&
  (key === WIPE_KEY ||
    [OFFERED, DECISION, FACT, OUTCOME].some(
      (prefix) => key.startsWith(prefix) && isUuid(key.slice(prefix.length)),
    ));

const isDescriptor = (value: unknown): value is KrStockDescriptor =>
  isRecord(value) &&
  Object.keys(value).length === 5 &&
  isStockKey(value.key) &&
  isUuid(value.ver) &&
  isDigest(value.valueDigest) &&
  isDigest(value.wrapperDigest) &&
  (value.key === WIPE_KEY
    ? value.kind === 'wipe'
    : value.kind === 'value' || value.kind === 'tombstone');

const isChange = (value: unknown): value is KrCapturedChange =>
  isRecord(value) &&
  Object.keys(value).length === 2 &&
  (value.kind === 'put'
    ? isDescriptor(value.record)
    : value.kind === 'delete' && isStockKey(value.key) && value.key !== WIPE_KEY);

export const isCaptureStock = (value: unknown): value is readonly KrStockDescriptor[] =>
  Array.isArray(value) &&
  value.length <= KR_CAPTURE_MAX_ROWS &&
  value.every(isDescriptor);

const isWireHeader = (op: Record<string, unknown>): boolean =>
  [op.actionType, op.entityType].every(
    (part) => typeof part === 'string' && part.length > 0 && part.length <= 255,
  ) &&
  (op.entityId === undefined || typeof op.entityId === 'string') &&
  (op.entityIds === undefined ||
    (Array.isArray(op.entityIds) &&
      op.entityIds.every((part) => typeof part === 'string'))) &&
  Number.isSafeInteger(op.schemaVersion) &&
  Number.isSafeInteger(op.timestamp) &&
  isRecord(op.vectorClock) &&
  Object.values(op.vectorClock).every((seq) => Number.isSafeInteger(seq));

const isWire = (row: KrCapturedRow): boolean => {
  const op: unknown = JSON.parse(row.wire);
  if (!isRecord(op) || !Object.keys(op).every((key) => fields.has(key))) return false;
  return (
    isWireHeader(op) &&
    op.id === row.position.opId &&
    op.clientId === row.clientId &&
    op.isPayloadEncrypted === true &&
    typeof op.payload === 'string' &&
    op.payload.length > 0 &&
    (row.kind === 'initial-import'
      ? op.opType === 'SYNC_IMPORT' &&
        op.entityType === 'ALL' &&
        op.entityId === undefined &&
        op.entityIds === undefined &&
        (op.syncImportReason === undefined || op.syncImportReason === 'SERVER_MIGRATION')
      : op.syncImportReason === undefined &&
        (op.opType === 'CRT' ||
          op.opType === 'UPD' ||
          op.opType === 'DEL' ||
          op.opType === 'BATCH' ||
          op.opType === 'MOV')) &&
    op.repairBaseServerSeq === undefined &&
    jcs(op) === row.wire &&
    sha256(row.wire) === row.position.wireDigest
  );
};

export const isCaptureRow = (value: unknown): value is KrCapturedRow => {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 5 ||
    !isCapturePosition(value.position) ||
    typeof value.clientId !== 'string' ||
    !value.clientId ||
    value.clientId.length > 255 ||
    typeof value.wire !== 'string' ||
    Buffer.byteLength(value.wire) > KR_CAPTURE_MAX_BYTES ||
    !Array.isArray(value.changes) ||
    !value.changes.every(isChange) ||
    (value.position.serverSeq === 1
      ? value.kind !== 'initial-import' || value.changes.length !== 0
      : value.kind !== 'delta')
  )
    return false;
  return isWire(value as unknown as KrCapturedRow);
};

const compareKey = (a: KrStockDescriptor, b: KrStockDescriptor): number =>
  a.key < b.key ? -1 : Number(a.key > b.key);

export const assembleKrCapture = (
  identity: KrArchiveIdentity,
  initial: KrSnapshotAnchor,
  rows: readonly KrCapturedRow[],
  current: readonly KrStockDescriptor[],
): KrWireCapture | undefined => {
  const first = rows.at(0)?.position;
  const head = rows.at(-1)?.position;
  if (!first || !head || !sameKrPosition(first, initial.source)) return undefined;
  const physical = new Map<string, KrStockDescriptor>();
  let wipe: KrPosition | null = null;
  for (const { position, changes } of rows) {
    const keys = new Set<string>();
    for (const change of changes) {
      const key = change.kind === 'put' ? change.record.key : change.key;
      if (keys.has(key)) return undefined;
      keys.add(key);
      if (change.kind === 'delete') physical.delete(key);
      else {
        const { record } = change;
        if (record.kind === 'wipe') {
          if (changes.length !== 1 || physical.get(key)?.ver === record.ver)
            return undefined;
          wipe = position;
        }
        physical.set(key, record);
      }
    }
  }
  const stock = [...physical.values()].sort(compareKey);
  if (jcs(stock) !== jcs([...current].sort(compareKey))) return undefined;
  return {
    ...identity,
    format: KR_CAPTURE_FORMAT,
    initial,
    head,
    rows,
    physical: stock,
    wipe,
  };
};

export const readCapture = (bytes: string): KrWireCapture | undefined => {
  const value: unknown = JSON.parse(bytes);
  if (
    !isRecord(value) ||
    value.format !== KR_CAPTURE_FORMAT ||
    !isCaptureIdentity(value) ||
    !isCapturePosition(value.head) ||
    !Array.isArray(value.rows) ||
    value.head.serverSeq !== value.rows.length ||
    !isRecord(value.initial) ||
    !isCaptureStock(value.physical)
  )
    return undefined;
  const line = captureLine(value.scope);
  const { initial } = value;
  if (
    !isCapturePosition(initial.source) ||
    initial.format !== 1 ||
    jcs(initial.line) !== jcs(line) ||
    initial.stockDigest !==
      sha256(jcs(['planner.assistant-kr.stock.v1', line, initial.source, []]))
  )
    return undefined;
  const ids = new Set<string>();
  const rows: unknown[] = value.rows;
  if (
    !rows.every((row, index) => {
      if (
        !isCaptureRow(row) ||
        row.position.serverSeq !== index + 1 ||
        ids.has(row.position.opId)
      )
        return false;
      ids.add(row.position.opId);
      return true;
    })
  )
    return undefined;
  const capture = assembleKrCapture(
    captureIdentity(value),
    { format: 1, line, source: initial.source, stockDigest: initial.stockDigest },
    rows as KrCapturedRow[],
    value.physical,
  );
  return capture && jcs(capture) === bytes ? capture : undefined;
};
