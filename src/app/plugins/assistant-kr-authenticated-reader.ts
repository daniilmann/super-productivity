import type { KrCapturedWire } from '../../../electron/assistant-exchange/kr-capture-protocol';
import {
  KR_CAPTURE_MAX_BYTES,
  KR_CAPTURE_MAX_ROWS,
} from '../../../electron/assistant-exchange/kr-capture-protocol';
import { isFullStateOpType } from '../op-log/core/operation.types';
import type {
  OperationSyncCapable,
  SyncOperation,
} from '../op-log/sync-providers/provider.interface';
import { isKrInitialImport, readPositionedKrOps } from './assistant-kr-contiguous-read';
import { isUuid } from './assistant-kr-journal-projection';
import {
  canonicalKrWire,
  digestKrText,
  krWirePosition,
  verifyKrInitialStock,
  sameKrPosition,
} from './assistant-kr-readback-format';
import type {
  KrInitialStock,
  KrPosition,
  KrReadbackLine,
  KrServerOperation,
  KrServerReadback,
} from './assistant-kr-readback-ports';
import {
  initialPluginData,
  readKrStockChanges,
  readKrStockValues,
} from './assistant-kr-stock-read';

type Download = Pick<OperationSyncCapable, 'downloadOps'>;

export const readKrGenesis = async (
  provider: Download,
  line: KrReadbackLine,
  initial: KrInitialStock,
  decrypt: (ops: SyncOperation[]) => Promise<SyncOperation[]>,
  isCurrent: () => boolean,
): Promise<boolean> => {
  if (initial.kind !== 'clean-pairing' || !isCurrent()) return false;
  const page = await provider.downloadOps(0, undefined, 1);
  const row = page.ops[0];
  const expectsMore = page.latestSeq > 1;
  if (
    !isCurrent() ||
    page.gapDetected ||
    page.ops.length !== 1 ||
    !Number.isSafeInteger(page.latestSeq) ||
    page.latestSeq < 1 ||
    page.hasMore !== expectsMore ||
    row.serverSeq !== 1 ||
    !isKrInitialImport(row.op)
  )
    return false;
  const position = await krWirePosition(row);
  if (!isCurrent()) return false;
  const op = (await decrypt([row.op])).at(0);
  return (
    isCurrent() &&
    op?.id === position.opId &&
    op.isPayloadEncrypted === false &&
    (await verifyKrInitialStock(
      initial,
      line,
      position,
      await readKrStockValues(initialPluginData(op.payload)),
    )) &&
    isCurrent()
  );
};

export interface KrOwnPageCheck {
  readonly opIds: ReadonlySet<string>;
  verify(
    page: readonly KrServerOperation[],
    own: ReadonlyMap<string, SyncOperation>,
  ): boolean;
}

export type KrCapturePage = (
  wire: readonly KrCapturedWire[],
  operations: readonly KrServerOperation[],
) => Promise<boolean>;

export const readAuthenticatedKrHistory = async (
  provider: Download,
  context: {
    readonly line: KrReadbackLine;
    readonly applied: number;
    readonly initial?: KrInitialStock;
    readonly isCurrent: () => boolean;
    decrypt(ops: SyncOperation[]): Promise<SyncOperation[]>;
  },
  checkOwnPage?: KrOwnPageCheck,
  capturePage?: KrCapturePage,
): Promise<KrServerReadback | undefined> => {
  const { applied, initial, line } = context;
  if (!Number.isSafeInteger(applied) || applied < 1) return undefined;
  try {
    let initialSeen = false;
    let capturedBytes = 0;
    const encoder = new TextEncoder();
    const operations: KrServerOperation[] = [];
    const head = await readPositionedKrOps(provider, context.isCurrent, async (wire) => {
      if (
        wire.some(
          ({ serverSeq, op }) =>
            serverSeq > applied ||
            !isUuid(op.id) ||
            !op.clientId ||
            op.isPayloadEncrypted !== true ||
            typeof op.payload !== 'string',
        )
      )
        return false;

      const captured: KrCapturedWire[] = [];
      if (capturePage) {
        for (const { op, serverSeq } of wire) {
          const canonical = canonicalKrWire(op);
          capturedBytes += encoder.encode(canonical).byteLength;
          if (capturedBytes > KR_CAPTURE_MAX_BYTES || serverSeq > KR_CAPTURE_MAX_ROWS)
            return false;
          captured.push({
            position: {
              serverSeq,
              opId: op.id,
              wireDigest: await digestKrText(canonical),
            },
            clientId: op.clientId,
            wire: canonical,
          });
        }
      }
      const positions = capturePage
        ? captured.map(({ position }) => position)
        : await Promise.all(wire.map(krWirePosition));
      if (!context.isCurrent()) return false;
      const decoded = await context.decrypt(wire.map(({ op }) => op));
      if (!context.isCurrent() || decoded.length !== positions.length) return false;
      const page: KrServerOperation[] = [];
      for (const [index, op] of decoded.entries()) {
        const position = positions[index];
        if (
          op.id !== position.opId ||
          op.isPayloadEncrypted !== false ||
          (capturePage && op.clientId !== captured[index].clientId)
        )
          return false;
        if (isFullStateOpType(op.opType)) {
          const values = await readKrStockValues(initialPluginData(op.payload));
          if (!(await verifyKrInitialStock(initial, line, position, values)))
            return false;
          // The pinned Telos working-reference reader admits only official clean genesis.
          if (initial?.kind !== 'clean-pairing') return false;
          initialSeen = true;
          page.push({ ...position, kind: 'initial-import', encrypted: true, values });
        } else {
          page.push({
            ...position,
            kind: 'delta',
            clientId: op.clientId,
            changes: await readKrStockChanges(op),
          });
        }
        if (!context.isCurrent()) return false;
      }
      if (checkOwnPage) {
        const own = new Map<string, SyncOperation>();
        for (const [index, op] of decoded.entries()) {
          const observed = page[index];
          if (
            observed.kind === 'delta' &&
            observed.changes.length &&
            checkOwnPage.opIds.has(op.id)
          ) {
            own.set(op.id, op);
          }
        }
        if (!checkOwnPage.verify(page, own)) return false;
      }
      if (capturePage && (!(await capturePage(captured, page)) || !context.isCurrent()))
        return false;
      for (const operation of page) operations.push(operation);
      return true;
    });
    if (head !== applied || !!initial !== initialSeen || !context.isCurrent())
      return undefined;
    return { line, head, operations };
  } catch {
    return undefined;
  }
};

export const hasSameKrHead = async (
  provider: Download,
  head: number,
): Promise<boolean> => {
  const page = await provider.downloadOps(head, undefined, 1);
  return (
    page.latestSeq === head &&
    !page.gapDetected &&
    page.snapshotVectorClock === undefined &&
    !page.hasMore &&
    page.ops.length === 0
  );
};

export const hasExactKrHead = async (
  provider: Download,
  expected: KrPosition,
): Promise<boolean> => {
  const { serverSeq } = expected;
  const page = await provider.downloadOps(serverSeq - 1, undefined, 1);
  const row = page.ops.at(0);
  return (
    !!row &&
    page.ops.length === 1 &&
    page.latestSeq === serverSeq &&
    !page.gapDetected &&
    !page.hasMore &&
    (page.snapshotVectorClock === undefined ||
      (serverSeq === 1 && isKrInitialImport(row.op))) &&
    sameKrPosition(await krWirePosition(row), expected)
  );
};
