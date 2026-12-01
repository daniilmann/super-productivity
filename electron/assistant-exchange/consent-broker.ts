import { randomUUID } from 'node:crypto';

export interface AssistantScope {
  profileId: string;
  generation: number;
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
  ) => Promise<string | undefined>;
  serializeTurn: (text: string) => string;
  post: (
    request: { recipient: Readonly<AssistantRecipient>; body: Uint8Array },
    credential: string,
  ) => Promise<void>;
}

interface PendingPreview {
  shown: AssistantPreview;
  bytes: Uint8Array;
}

const MAX_TURN_BYTES = 256 * 1024;

export const isSameAssistantScope = (a: AssistantScope, b: AssistantScope): boolean =>
  a.profileId === b.profileId && a.generation === b.generation;

export const isSameAssistantRecipient = (
  a: AssistantRecipient,
  b: AssistantRecipient,
): boolean => a.providerId === b.providerId && a.model === b.model && a.url === b.url;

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
    if (
      !live ||
      !surface ||
      live.senderFrame !== surface.senderFrame ||
      live.documentSessionId !== surface.documentSessionId ||
      !isSameAssistantScope(live, surface)
    ) {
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

  const getCredential = async (
    session: AssistantSurface,
    recipient: AssistantRecipient,
  ): Promise<string | undefined> => {
    try {
      return (
        (await ports.readCredential(
          { profileId: session.profileId, generation: session.generation },
          { ...recipient },
        )) || undefined
      );
    } catch {
      return undefined;
    }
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
        const bytes = Buffer.from(ports.serializeTurn(text), 'utf8');
        if (bytes.length === 0 || bytes.length > MAX_TURN_BYTES) {
          return undefined;
        }
        const shown = {
          bindingId: randomUUID(),
          body: bytes.toString('utf8'),
          recipient,
        };
        preview = { shown, bytes };
        return { ...shown, recipient: { ...recipient } };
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
    getAvailability: async () => {
      const session = getSession();
      if (!session) {
        return assistantUnavailable('session-unavailable');
      }
      const recipient = getRecipient();
      if (!recipient) {
        return assistantUnavailable('adapter-unavailable');
      }
      const credential = await getCredential(session, recipient);
      const currentRecipient = getRecipient();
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
    },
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

      const credential = await getCredential(session, recipient);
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
