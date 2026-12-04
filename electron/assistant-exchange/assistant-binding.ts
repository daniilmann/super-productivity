import { randomUUID } from 'node:crypto';
import type {
  AssistantAvailability,
  AssistantExchangePorts,
  AssistantPreview,
  AssistantRecipient,
  AssistantScope,
  AssistantSurface,
} from './consent-broker';

export interface PendingPreview {
  shown: AssistantPreview;
  bytes: Uint8Array;
}

export const MAX_TURN_BYTES = 256 * 1024;

export const isSameAssistantScope = (a: AssistantScope, b: AssistantScope): boolean =>
  a.profileId === b.profileId && a.generation === b.generation && a.lineId === b.lineId;

export const isSameAssistantRecipient = (
  a: AssistantRecipient,
  b: AssistantRecipient,
): boolean => a.providerId === b.providerId && a.model === b.model && a.url === b.url;

export const isSameAssistantSurface = (
  a: AssistantSurface,
  b: AssistantSurface,
): boolean =>
  a.senderFrame === b.senderFrame &&
  a.documentSessionId === b.documentSessionId &&
  isSameAssistantScope(a, b);

export const getPinnedAssistantRecipient = (
  getRecipient: AssistantExchangePorts['getRecipient'],
): AssistantRecipient | undefined => {
  try {
    const recipient = getRecipient();
    if (!recipient?.providerId || !recipient.model || recipient.method !== 'POST') {
      return undefined;
    }
    const url = new URL(recipient.url);
    if (
      url.protocol === 'https:' &&
      url.href === recipient.url &&
      !url.username &&
      !url.password &&
      !url.hash
    ) {
      return {
        providerId: recipient.providerId,
        model: recipient.model,
        url: recipient.url,
        method: recipient.method,
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
};

export const assistantUnavailable = (
  reason: Extract<AssistantAvailability, { status: 'unavailable' }>['reason'],
): AssistantAvailability => ({ status: 'unavailable', reason, manualAvailable: true });

export const createAssistantBinding = (
  body: string,
  recipient: AssistantRecipient,
): PendingPreview | undefined => {
  const bytes = Buffer.from(body, 'utf8');
  if (bytes.length === 0 || bytes.length > MAX_TURN_BYTES) {
    return undefined;
  }
  return {
    shown: { bindingId: randomUUID(), body: bytes.toString('utf8'), recipient },
    bytes,
  };
};

export const assistantScope = ({
  profileId,
  generation,
}: AssistantScope): AssistantScope => ({ profileId, generation });

export const readAssistantCredential = async (
  readCredential: AssistantExchangePorts['readCredential'],
  scope: AssistantScope,
  recipient: AssistantRecipient,
): Promise<string | undefined> => {
  try {
    return (await readCredential(assistantScope(scope), { ...recipient })) || undefined;
  } catch {
    return undefined;
  }
};

export const getAssistantAvailability = async (
  getSession: () => AssistantSurface | undefined,
  ports: Pick<AssistantExchangePorts, 'getRecipient' | 'readCredential'>,
): Promise<AssistantAvailability> => {
  const session = getSession();
  if (!session) {
    return assistantUnavailable('session-unavailable');
  }
  const recipient = getPinnedAssistantRecipient(ports.getRecipient);
  if (!recipient) {
    return assistantUnavailable('adapter-unavailable');
  }
  const credential = await readAssistantCredential(
    ports.readCredential,
    session,
    recipient,
  );
  const currentRecipient = getPinnedAssistantRecipient(ports.getRecipient);
  if (
    getSession() !== session ||
    !currentRecipient ||
    !isSameAssistantRecipient(recipient, currentRecipient)
  ) {
    return assistantUnavailable('session-unavailable');
  }
  return credential
    ? { status: 'available' }
    : assistantUnavailable('credential-unavailable');
};
