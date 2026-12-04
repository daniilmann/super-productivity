import type {
  KrCapturedChange,
  KrCapturedRow,
  KrCapturedWire,
} from '../../../electron/assistant-exchange/kr-capture-protocol';
import { isUuid, WIPE } from './assistant-kr-journal-projection';
import { digestKrText, isKrObject } from './assistant-kr-readback-format';
import type {
  KrServerOperation,
  KrStockDescriptor,
  KrStockValue,
} from './assistant-kr-readback-ports';

/** Stock metadata only. Telos still owns validation of its journal and signatures. */
const describe = async (value: KrStockValue): Promise<KrStockDescriptor> => {
  const { key, bytes, wrapperDigest } = value;
  const record: unknown = JSON.parse(bytes);
  if (!isKrObject(record)) throw new Error('Invalid protected record');
  const { v, ver, at, deleted } = record;
  if (
    typeof ver !== 'string' ||
    !isUuid(ver) ||
    typeof at !== 'number' ||
    !Number.isSafeInteger(at) ||
    !Number.isFinite(new Date(at).getTime()) ||
    (key === WIPE ? (v !== 1 && v !== 2) || Object.keys(record).length !== 3 : v !== 2) ||
    (deleted !== undefined &&
      (deleted !== true || v !== 2 || Object.keys(record).length !== 4))
  )
    throw new Error('Invalid protected stock descriptor');
  return {
    key,
    ver,
    kind: key === WIPE ? 'wipe' : deleted === true ? 'tombstone' : 'value',
    valueDigest: await digestKrText(bytes),
    wrapperDigest,
  };
};

export const describeKrCapturePage = (
  wire: readonly KrCapturedWire[],
  operations: readonly KrServerOperation[],
): Promise<KrCapturedRow[]> =>
  Promise.all(
    operations.map(async (op, index) => {
      const changes: KrCapturedChange[] =
        op.kind === 'initial-import'
          ? await Promise.all(
              op.values.map(async (value) => ({
                kind: 'put',
                record: await describe(value),
              })),
            )
          : await Promise.all(
              op.changes.map(async (change) =>
                change.kind === 'delete'
                  ? change
                  : { kind: 'put', record: await describe(change.value) },
              ),
            );
      return { ...wire[index], kind: op.kind, changes };
    }),
  );

export const describeKrCaptureStock = (
  values: readonly KrStockValue[],
): Promise<KrStockDescriptor[]> => Promise.all(values.map(describe));
