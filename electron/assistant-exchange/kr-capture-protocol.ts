import type {
  KrPosition,
  KrReadAuthorityCapture,
  KrSnapshotAnchor,
  KrStockDescriptor,
} from '../../src/app/plugins/assistant-kr-readback-ports';
import type { KrLine } from './kr-host-protocol';

export const KR_CAPTURE_READY = 'assistant-kr-capture:ready';
export const KR_CAPTURE_BIND = 'assistant-kr-capture:bind';
export const KR_CAPTURE_WRITE = 'assistant-kr-capture:write';
export const KR_CAPTURE_FORMAT = 'planner.assistant-kr.wire-capture.v1';
export const KR_CAPTURE_MAX_BYTES = 64 * 1024 * 1024;
export const KR_CAPTURE_MAX_ROWS = 100_000;

export interface KrCapturedWire {
  readonly position: KrPosition;
  readonly clientId: string;
  readonly wire: string;
}

export type KrCapturedChange =
  | { readonly kind: 'put'; readonly record: KrStockDescriptor }
  | { readonly kind: 'delete'; readonly key: string };

export interface KrCapturedRow extends KrCapturedWire {
  readonly kind: 'initial-import' | 'delta';
  readonly changes: readonly KrCapturedChange[];
}

export interface KrArchiveIdentity {
  readonly scope: KrLine;
  readonly registryRevision: string;
  readonly registryDigest: string;
  readonly authorityUntil: number;
}

export interface KrWireCapture extends KrArchiveIdentity {
  readonly format: typeof KR_CAPTURE_FORMAT;
  readonly initial: KrSnapshotAnchor;
  readonly head: KrPosition;
  readonly rows: readonly KrCapturedRow[];
  readonly physical: readonly KrStockDescriptor[];
  readonly wipe: KrPosition | null;
}

export interface KrCaptureBinding {
  readonly id: string;
  readonly authority: KrReadAuthorityCapture;
}

export type KrCaptureCommand =
  | { readonly action: 'invalidate' }
  | { readonly action: 'begin' }
  | { readonly action: 'page'; readonly rows: readonly KrCapturedRow[] }
  | {
      readonly action: 'prepare';
      readonly head: number;
      readonly physical: readonly KrStockDescriptor[];
    }
  | { readonly action: 'commit'; readonly head: number }
  | { readonly action: 'confirm'; readonly head: KrPosition };

export interface KrCapturePreload {
  connect(receive: (binding: KrCaptureBinding | null) => void): void;
  write(binding: string, command: KrCaptureCommand): Promise<boolean>;
}
