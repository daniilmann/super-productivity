import {
  createAssistantBinding,
  getAssistantAvailability,
  getPinnedAssistantRecipient,
  isSameAssistantRecipient,
  isSameAssistantSurface,
  MAX_TURN_BYTES,
  readAssistantCredential,
  type PendingPreview,
} from './assistant-binding';

export {
  assistantUnavailable,
  getPinnedAssistantRecipient,
  isSameAssistantRecipient,
  isSameAssistantScope,
} from './assistant-binding';
export { createAssistantDialogue } from './assistant-dialogue';

export interface AssistantScope {
  profileId: string;
  generation: number;
  lineId?: string;
}

export interface AssistantSurface extends AssistantScope {
  senderFrame: object;
  documentSessionId: string;
}

export interface AssistantRecipient {
  providerId: string;
  model: string;
  url: string;
  method: 'POST';
}

export interface AssistantPreview {
  accountLabel?: string;
  bindingId: string;
  body: string;
  recipient: AssistantRecipient;
}

export type AssistantAvailability =
  | { status: 'available' }
  | {
      status: 'unavailable';
      reason: 'adapter-unavailable' | 'credential-unavailable' | 'session-unavailable';
      manualAvailable: true;
    };

export type AssistantSendResult = { status: 'denied' | 'pending' | 'sent' | 'unknown' };

export interface AssistantExchangePorts {
  getRecipient: () =>
    | (Omit<AssistantRecipient, 'method'> & { method: string })
    | undefined;
  readCredential: (
    scope: Readonly<AssistantScope>,
    recipient: Readonly<AssistantRecipient>,
    trustBinding?: string,
  ) => Promise<string | undefined>;
  serializeTurn: (text: string) => string;
  post: (
    request: { recipient: Readonly<AssistantRecipient>; body: Uint8Array },
    credential: string,
  ) => Promise<void>;
}

export interface AssistantConsentBroker {
  createPreview: (senderFrame: object, text: string) => AssistantPreview | undefined;
  revokePreview: (bindingId: string) => void;
  revokeCurrentPreview: () => void;
  getAvailability: () => Promise<AssistantAvailability>;
  getStatus: (senderFrame: object, bindingId: string) => AssistantSendResult;
  send: (senderFrame: object, bindingId: string) => Promise<AssistantSendResult>;
}

export const createAssistantConsentBroker = (
  ports: AssistantExchangePorts & { getLiveSurface: () => AssistantSurface | undefined },
): AssistantConsentBroker => {
  let surface: AssistantSurface | undefined;
  let preview: PendingPreview | undefined;
  const outcomes = new Map<string, AssistantSendResult['status']>();

  const getSession = (): AssistantSurface | undefined => {
    const live = ports.getLiveSurface();
    if (!live || !surface || !isSameAssistantSurface(live, surface)) {
      preview = undefined;
      outcomes.clear();
      surface = live && { ...live };
    }
    return surface;
  };

  const getRecipient = (): AssistantRecipient | undefined =>
    getPinnedAssistantRecipient(ports.getRecipient);

  const revokeCurrentPreview = (): void => {
    const bindingId = preview?.shown.bindingId;
    if (bindingId && outcomes.has(bindingId)) {
      outcomes.set(bindingId, 'denied');
    }
    preview = undefined;
  };

  const getStatus: AssistantConsentBroker['getStatus'] = (senderFrame, bindingId) => ({
    status:
      getSession()?.senderFrame === senderFrame
        ? (outcomes.get(bindingId) ?? 'denied')
        : 'denied',
  });

  return {
    createPreview: (senderFrame, text) => {
      if (getSession()?.senderFrame !== senderFrame) {
        return undefined;
      }
      revokeCurrentPreview();
      const recipient = getRecipient();
      if (!recipient || !text.trim() || Buffer.byteLength(text) > MAX_TURN_BYTES) {
        return undefined;
      }
      try {
        preview = createAssistantBinding(ports.serializeTurn(text), recipient);
        return preview && { ...preview.shown, recipient: { ...recipient } };
      } catch {
        return undefined;
      }
    },
    revokePreview: (bindingId) => {
      if (preview?.shown.bindingId === bindingId) {
        revokeCurrentPreview();
      }
    },
    revokeCurrentPreview,
    getAvailability: () => getAssistantAvailability(getSession, ports),
    getStatus,
    send: async (senderFrame, bindingId) => {
      const session = getSession();
      if (!session || session.senderFrame !== senderFrame) {
        return { status: 'denied' };
      }

      const known = outcomes.get(bindingId);
      if (known) {
        return { status: known };
      }
      const request = preview;
      if (!request || request.shown.bindingId !== bindingId) {
        return { status: 'denied' };
      }

      const { recipient } = request.shown;
      const currentRecipient = getRecipient();
      if (!currentRecipient || !isSameAssistantRecipient(recipient, currentRecipient)) {
        preview = undefined;
        return { status: 'denied' };
      }
      outcomes.set(bindingId, 'pending');

      const credential = await readAssistantCredential(
        ports.readCredential,
        session,
        recipient,
      );
      const recipientAfterRead = getRecipient();
      if (getSession() !== session) {
        return { status: 'denied' };
      }
      if (
        preview !== request ||
        !credential ||
        !recipientAfterRead ||
        !isSameAssistantRecipient(recipient, recipientAfterRead)
      ) {
        if (preview === request) {
          preview = undefined;
        }
        outcomes.set(bindingId, 'denied');
        return { status: 'denied' };
      }

      preview = undefined;
      let status: 'sent' | 'unknown';
      try {
        await ports.post(
          { recipient: { ...recipient }, body: request.bytes },
          credential,
        );
        status = 'sent';
      } catch {
        status = 'unknown';
      }
      if (getSession() !== session) {
        return { status: 'unknown' };
      }
      outcomes.set(bindingId, status);
      return { status };
    },
  };
};
