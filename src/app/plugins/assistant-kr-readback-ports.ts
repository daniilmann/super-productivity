import type { KrLine as KrHostLine } from '../../../electron/assistant-exchange/kr-host-protocol';
import type { KrWireRow } from './assistant-kr-contiguous-read';

export type KrReadbackLine = Pick<KrHostLine, 'lineId' | 'httpsOrigin' | 'accountId'>;

export interface KrPosition {
  readonly serverSeq: number;
  readonly opId: string;
  readonly wireDigest: string;
}

export interface KrStockValue {
  readonly key: string;
  readonly bytes: string;
  readonly wrapperDigest: string;
}

export interface KrStockDescriptor {
  readonly key: string;
  readonly ver: string;
  readonly kind: 'value' | 'tombstone' | 'wipe';
  readonly valueDigest: string;
  readonly wrapperDigest: string;
}

export interface KrSnapshotAnchor {
  readonly format: number;
  readonly line: KrReadbackLine;
  readonly source: KrPosition;
  readonly stockDigest: string;
}

export type KrInitialStock =
  | { readonly kind: 'clean-pairing'; readonly anchor: KrSnapshotAnchor }
  | {
      readonly kind: 'retained-stock';
      readonly anchor: KrSnapshotAnchor;
      readonly rows: readonly KrStockDescriptor[];
    };

export interface KrReadAuthorityCapture {
  readonly scope: KrHostLine;
  readonly registryRevision: string;
  readonly until: number;
  readonly initial: KrInitialStock;
}

export interface KrReadAuthority extends KrReadAuthorityCapture {
  /** Monotonic lifetime of the C1 document and the independently held registry revision. */
  isCurrent(): boolean;
}

export interface KrReadAuthorityPort {
  // Supplied by trusted host wiring. The independent registry predates the readback;
  // the SuperSync response, local operation log, SQL and Export cannot supply it.
  open(scope: KrHostLine): Promise<KrReadAuthority | undefined>;
}

export type KrStockChange =
  | { readonly kind: 'put'; readonly value: KrStockValue }
  | { readonly kind: 'delete'; readonly key: string };

export type KrServerOperation = KrPosition &
  (
    | {
        readonly kind: 'initial-import';
        readonly encrypted: true;
        readonly values: readonly KrStockValue[];
      }
    | {
        readonly kind: 'delta';
        readonly clientId: string;
        readonly changes: readonly KrStockChange[];
      }
  );

export interface KrServerReadback {
  readonly line: KrReadbackLine;
  readonly head: number;
  readonly operations: readonly KrServerOperation[];
}

export interface KrHostObservation {
  readonly line: KrReadbackLine;
  readonly registryRevision: string;
  readonly initial?: KrSnapshotAnchor;
  readonly current: readonly KrStockValue[];
  readonly readback: KrServerReadback;
  readonly isCurrent: () => boolean;
  readonly refreshHead: () => Promise<boolean>;
}

export interface KrLiveCut {
  readonly cut: KrPosition;
  readonly initial?: KrSnapshotAnchor;
  readonly observedHead: KrPosition;
  readonly readback: KrServerReadback;
}

// B3/B6 must authorize and fence this separate native operator port. A sink receives
// the ordered interval (cut, observedHead] only from a complete, verified capture
// or independently retained archive. Neither UI observations nor SQL supply the wire.
export interface KrOperatorTailPort {
  readVerifiedTail(
    request: {
      readonly scope: KrHostLine;
      readonly cut: KrPosition;
      readonly observedHead: KrPosition;
    },
    sink: (position: KrPosition, wire: Readonly<KrWireRow['op']>) => Promise<void>,
  ): Promise<boolean>;
}
