import type {
  JournalCaptureAddressV1,
  JournalCaptureOutcomeV1,
  JournalCaptureRequestV1,
  JournalCommittedValueV1,
  JournalExecutorApiV1,
  JournalProfileBindingV1,
  JournalReceiptV1,
  JournalViewApiV1,
} from '../../../packages/plugin-api/src/journal-profile';
import { isJournalKey, isJournalUuid, parseJournalValue } from './journal-profile-value';
import { sha256 } from './save-confirmation/receipt-store';

type AppendResult = 'committed' | 'rejected' | 'unknown';
type DeliveryReceipt = Pick<JournalReceiptV1, 'sync' | 'receipt'>;
type CommittedSnapshot = { current: JournalCommittedValueV1; wipe: string | null };
type JournalValue = NonNullable<ReturnType<typeof parseJournalValue>>;

export interface JournalCapturePorts {
  isCaptureReady(binding: JournalProfileBindingV1): boolean;
  /** Read the applied value and wipe together, excluding in-flight writes. */
  readCommitted(
    binding: JournalProfileBindingV1,
    key: string,
  ): Promise<CommittedSnapshot>;
  /** Recheck admission and preconditions before dispatch, then prove the append outcome. */
  append(
    binding: JournalProfileBindingV1,
    request: Readonly<JournalCaptureRequestV1>,
  ): Promise<AppendResult>;
  triggerSync(binding: JournalProfileBindingV1): void;
  /** Read delivery evidence for the original append at this address. */
  readDeliveryReceipt(
    binding: JournalProfileBindingV1,
    address: JournalCaptureAddressV1,
  ): Promise<DeliveryReceipt>;
}

export type JournalCaptureV1 = Pick<JournalExecutorApiV1, 'captureJournalWrite'> &
  Pick<JournalViewApiV1, 'getJournalCaptureState' | 'getJournalSaveReceipt'>;

type Attempt = {
  request: Readonly<JournalCaptureRequestV1>;
  outcome: JournalCaptureOutcomeV1;
  appendAddress?: Readonly<JournalCaptureAddressV1>;
};

const PENDING = Object.freeze({ state: 'pending' } as const);
const UNKNOWN = Object.freeze({ state: 'unknown' } as const);
const UNREAD = Object.freeze({ state: 'unread' } as const);
const REJECTED = Object.freeze({ state: 'rejected', code: 'capture-rejected' } as const);
const CLOSED = Object.freeze({
  state: 'rejected',
  code: 'profile-precondition',
} as const);
const CONFLICT = Object.freeze({ state: 'rejected', code: 'request-conflict' } as const);
const TRANSFERRED = Object.freeze({ state: 'committed', transferred: 1 } as const);
const REPLAYED = Object.freeze({ state: 'committed', transferred: 0 } as const);
const encoder = new TextEncoder();

const copyAddress = ({
  requestId,
  key,
  ver,
}: JournalCaptureAddressV1): JournalCaptureAddressV1 => ({ requestId, key, ver });

const isAddress = ({ requestId, key, ver }: JournalCaptureAddressV1): boolean =>
  isJournalUuid(requestId) && isJournalKey(key) && isJournalUuid(ver);

const hasRequestId = (request: unknown): boolean =>
  typeof request === 'object' &&
  request !== null &&
  'requestId' in request &&
  isJournalUuid(request.requestId);

const sameValue = (
  first: JournalCaptureRequestV1,
  second: JournalCaptureRequestV1,
): boolean =>
  first.key === second.key && first.ver === second.ver && first.value === second.value;

const samePreconditions = (
  first: JournalCaptureRequestV1,
  second: JournalCaptureRequestV1,
): boolean => first.base === second.base && first.expectedWipe === second.expectedWipe;

const matchesCurrent = (
  current: JournalCommittedValueV1,
  request: JournalCaptureRequestV1,
): boolean =>
  current.state === 'value' &&
  current.ver === request.ver &&
  current.value === request.value;

const isObservedVersion = (value: unknown): boolean =>
  value === 'absent' || isJournalUuid(value);

const parseRequestValue = (
  request: JournalCaptureRequestV1,
): ReturnType<typeof parseJournalValue> => {
  if (
    !isAddress(request) ||
    !isObservedVersion(request.base) ||
    request.base === request.ver ||
    !isObservedVersion(request.expectedWipe) ||
    typeof request.forceSync !== 'boolean'
  ) {
    return undefined;
  }
  const value = parseJournalValue(request.value, request.ver);
  if (!value || JSON.stringify(value) !== request.value) return undefined;
  return value;
};

const canAppend = (
  current: JournalCommittedValueV1,
  base: string,
  value: JournalValue,
  previous: JournalValue | undefined,
): boolean => {
  if (current.state === 'absent') return base === 'absent' && !('deleted' in value);
  if (current.state !== 'value' || current.ver !== base) return false;
  return (
    previous !== undefined &&
    !('deleted' in previous) &&
    ('deleted' in value || previous.createdAt === value.createdAt)
  );
};

/** Use one controller for the lifetime of the host's journal persistence scope. */
export const createJournalCaptureV1 = (ports: JournalCapturePorts): JournalCaptureV1 => {
  const attempts = new Map<JournalProfileBindingV1, Map<string, Attempt>>();
  const keyTails = new Map<string, Promise<void>>();
  // A void callback may still return a promise at runtime.
  const triggerSync: (binding: JournalProfileBindingV1) => unknown =
    ports.triggerSync.bind(ports);

  const readConfirmed = async (
    binding: JournalProfileBindingV1,
    key: string,
  ): Promise<CommittedSnapshot & { parsed?: JournalValue }> => {
    try {
      const { current, wipe } = await ports.readCommitted(binding, key);
      if (current.state === 'absent') return { current: { state: 'absent' }, wipe };
      if (current.state === 'value') {
        const { value, ver } = current;
        const parsed = parseJournalValue(value, ver);
        if (parsed) return { current: { state: 'value', value, ver }, wipe, parsed };
      }
    } catch {
      // Failed reads cannot establish a base or a wipe observation.
    }
    return { current: UNREAD, wipe: null };
  };

  const append = async (
    binding: JournalProfileBindingV1,
    attempt: Attempt,
  ): Promise<void> => {
    const { request } = attempt;
    try {
      const result = await ports.append(binding, request);
      if (result === 'committed') {
        attempt.appendAddress = Object.freeze(copyAddress(request));
        attempt.outcome = TRANSFERRED;
      } else {
        attempt.outcome = result === 'rejected' ? REJECTED : UNKNOWN;
      }
    } catch {
      attempt.outcome = UNKNOWN;
    }

    if (attempt.outcome.state !== 'committed') return;
    try {
      if (ports.isCaptureReady(binding)) {
        void Promise.resolve(triggerSync(binding)).catch(() => undefined);
      }
    } catch {
      // The append is already durable. A sync failure cannot change its outcome.
    }
  };

  const resolveAttempt = async (
    binding: JournalProfileBindingV1,
    attempt: Attempt,
    byId: ReadonlyMap<string, Attempt>,
    value: JournalValue,
  ): Promise<void> => {
    if (!ports.isCaptureReady(binding)) {
      attempt.outcome = CLOSED;
      return;
    }
    const { request } = attempt;
    const { current, wipe, parsed } = await readConfirmed(binding, request.key);
    if (!ports.isCaptureReady(binding)) {
      attempt.outcome = CLOSED;
      return;
    }
    if (wipe !== request.expectedWipe) {
      attempt.outcome = REJECTED;
      return;
    }

    if (matchesCurrent(current, request)) {
      for (const previous of byId.values()) {
        if (
          previous.appendAddress &&
          sameValue(previous.request, request) &&
          samePreconditions(previous.request, request)
        ) {
          attempt.appendAddress = previous.appendAddress;
          attempt.outcome = REPLAYED;
          return;
        }
      }
      attempt.outcome = UNKNOWN;
      return;
    }

    // An unsettled append may still become visible after this read.
    for (const previous of byId.values()) {
      if (
        previous !== attempt &&
        previous.outcome.state === 'unknown' &&
        sameValue(previous.request, request)
      ) {
        attempt.outcome = UNKNOWN;
        return;
      }
    }
    if (!canAppend(current, request.base, value, parsed)) {
      attempt.outcome = REJECTED;
      return;
    }
    await append(binding, attempt);
  };

  return {
    captureJournalWrite: async (binding, request) => {
      if (!ports.isCaptureReady(binding)) return CLOSED;
      if (!hasRequestId(request)) return REJECTED;

      let byId = attempts.get(binding);
      const existing = byId?.get(request.requestId);
      if (existing) {
        if (
          !sameValue(existing.request, request) ||
          !samePreconditions(existing.request, request) ||
          existing.request.forceSync !== request.forceSync
        ) {
          return CONFLICT;
        }
        return existing.outcome.state === 'committed' ? REPLAYED : existing.outcome;
      }

      const intent = Object.freeze({
        ...copyAddress(request),
        base: request.base,
        value: request.value,
        expectedWipe: request.expectedWipe,
        forceSync: request.forceSync,
      });
      const value = parseRequestValue(intent);
      if (!value) return REJECTED;

      if (!byId) {
        byId = new Map();
        attempts.set(binding, byId);
      }
      const attempt: Attempt = { request: intent, outcome: PENDING };
      byId.set(intent.requestId, attempt);

      const registered = byId;
      const tail = (keyTails.get(intent.key) ?? Promise.resolve())
        .then(() => resolveAttempt(binding, attempt, registered, value))
        .finally(() => {
          if (keyTails.get(intent.key) === tail) keyTails.delete(intent.key);
        });
      keyTails.set(intent.key, tail);
      await tail;
      return attempt.outcome;
    },

    getJournalCaptureState: async (binding, suppliedAddress) => {
      const address = copyAddress(suppliedAddress);
      const unavailable = { address, capture: UNKNOWN, current: UNREAD };
      if (!ports.isCaptureReady(binding) || !isAddress(address)) return unavailable;

      const { current } = await readConfirmed(binding, address.key);
      if (!ports.isCaptureReady(binding)) return unavailable;

      const attempt = attempts.get(binding)?.get(address.requestId);
      const capture =
        attempt?.request.key === address.key && attempt.request.ver === address.ver
          ? attempt.outcome
          : UNKNOWN;
      return { address, capture, current };
    },

    getJournalSaveReceipt: async (binding, suppliedAddress) => {
      const address = copyAddress(suppliedAddress);
      const unknown = { address, sync: 'ok', receipt: UNKNOWN } as const;
      if (!ports.isCaptureReady(binding) || !isAddress(address)) return unknown;

      const attempt = attempts.get(binding)?.get(address.requestId);
      if (
        !attempt?.appendAddress ||
        attempt.request.key !== address.key ||
        attempt.request.ver !== address.ver
      ) {
        return unknown;
      }
      try {
        const { sync, receipt } = await ports.readDeliveryReceipt(
          binding,
          attempt.appendAddress,
        );
        if (!ports.isCaptureReady(binding)) return unknown;
        if (receipt.state !== 'saved') return { address, sync, receipt };

        const { savedAt, valueSha256 } = receipt;
        const hash = await sha256(encoder.encode(attempt.request.value));
        if (!ports.isCaptureReady(binding)) return unknown;
        if (valueSha256 !== hash || !Number.isFinite(savedAt)) {
          return { ...unknown, sync };
        }

        const { current } = await readConfirmed(binding, address.key);
        if (!ports.isCaptureReady(binding)) return unknown;
        return {
          address,
          sync,
          receipt: matchesCurrent(current, attempt.request)
            ? { state: 'saved', savedAt, valueSha256 }
            : UNKNOWN,
        };
      } catch {
        return unknown;
      }
    },
  };
};
