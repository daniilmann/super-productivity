import type { SaveState } from './types';

declare const journalToken: unique symbol;
type JournalToken<T extends string> = string & { readonly [journalToken]: T };
export type JournalProfileBindingV1 = JournalToken<'binding'>;
export type JournalDraftConnectionV1 = JournalToken<'connection'>;
export type JournalDraftGrantV1 = JournalToken<'grant'>;

export type JournalProfileCapabilityV1 =
  | { version: 1; state: 'closed'; reason: 'ownership' | 'scope' | 'transition' }
  | {
      version: 1;
      state: 'ready';
      binding: JournalProfileBindingV1;
      sync: 'ready' | 'paused';
    };

export type JournalCaptureAddressV1 = { requestId: string; key: string; ver: string };
export type JournalCaptureRequestV1 = JournalCaptureAddressV1 & {
  base: string; // 'absent' or version UUID
  value: string; // Exact canonical value encoded as UTF-8
  expectedWipe: string; // 'absent' or wipe marker UUID
  forceSync: boolean;
};
export type JournalCaptureRejectionV1 =
  | 'profile-precondition'
  | 'request-conflict'
  | 'capture-rejected';
export type JournalCaptureOutcomeV1 =
  | { state: 'pending' | 'unknown' }
  | { state: 'committed'; transferred: 0 | 1 }
  | { state: 'rejected'; code: JournalCaptureRejectionV1 };
export type JournalCommittedValueV1 =
  | { state: 'value'; value: string; ver: string }
  | { state: 'absent' | 'unread' };
export type JournalCaptureStateV1 = {
  address: JournalCaptureAddressV1;
  capture: JournalCaptureOutcomeV1;
  current: JournalCommittedValueV1;
};
export type JournalReceiptV1 = {
  address: JournalCaptureAddressV1;
  sync: SaveState['sync'];
  receipt: SaveState['keys'][string];
};

export type JournalDraftOperationV1 =
  | { kind: 'list' | 'wipe-snapshot' }
  | {
      kind: 'read' | 'write' | 'claim' | 'update' | 'remove' | 'wipe-delete';
      key: string;
    }
  | { kind: 'wipe-mark'; key: 'meta:last-handled-wipe' };
export type JournalDraftReportV1 = 'complete' | 'abort' | 'open-failed';
export type JournalDraftSettlementV1 = 'settled' | 'pending' | 'unknown';

export interface JournalExecutorApiV1 {
  validateJournalProfileBinding(binding: JournalProfileBindingV1): Promise<boolean>;
  captureJournalWrite(
    binding: JournalProfileBindingV1,
    request: JournalCaptureRequestV1,
  ): Promise<JournalCaptureOutcomeV1>;
}

export interface JournalViewApiV1 {
  getJournalProfileCapability(): Promise<JournalProfileCapabilityV1>;
  getJournalCaptureState(
    binding: JournalProfileBindingV1,
    address: JournalCaptureAddressV1,
  ): Promise<JournalCaptureStateV1>;
  getJournalSaveReceipt(
    binding: JournalProfileBindingV1,
    address: JournalCaptureAddressV1,
  ): Promise<JournalReceiptV1>;
  /** Recheck the receipt's original binding in the editor before using the receipt. */
  isJournalReceiptBindingCurrent(binding: JournalProfileBindingV1): boolean;
  openJournalDraftConnection(
    binding: JournalProfileBindingV1,
  ): Promise<JournalDraftConnectionV1 | null>;
  reserveJournalDraftGrant(
    binding: JournalProfileBindingV1,
    connection: JournalDraftConnectionV1,
    operation: JournalDraftOperationV1,
  ): Promise<JournalDraftGrantV1 | null>;
  consumeJournalDraftGrant(
    binding: JournalProfileBindingV1,
    grant: JournalDraftGrantV1,
  ): IDBTransaction | null;
  releaseJournalDraftGrant(
    binding: JournalProfileBindingV1,
    grant: JournalDraftGrantV1,
  ): Promise<JournalDraftSettlementV1>;
  reportJournalDraftGrant(
    binding: JournalProfileBindingV1,
    grant: JournalDraftGrantV1,
    outcome: JournalDraftReportV1,
  ): Promise<JournalDraftSettlementV1>;
}

export type JournalMessageContextV1 = { journalBinding: JournalProfileBindingV1 };
/** The host accepts a direct response or a promise of a response. */
export type JournalMessageHandlerV1 = (
  message: unknown,
  context?: JournalMessageContextV1,
) => unknown;

export interface JournalPluginApiV1
  extends Partial<JournalExecutorApiV1>, Partial<JournalViewApiV1> {}
