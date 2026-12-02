import {
  getPinnedAssistantRecipient,
  isSameAssistantRecipient,
} from './assistant-binding';
import type {
  AssistantExchangePorts,
  AssistantRecipient,
  AssistantScope,
} from './consent-broker';

export interface AssistantCredentialSetup {
  confirmPresence: (
    scope: Readonly<AssistantScope>,
    recipient: Readonly<AssistantRecipient>,
    signal: AbortSignal,
    trustBinding?: string,
  ) => Promise<boolean>;
  writeCredential: (
    scope: Readonly<AssistantScope>,
    recipient: Readonly<AssistantRecipient>,
    credential: string,
    signal: AbortSignal,
    trustBinding?: string,
  ) => void | Promise<void>;
}

type ReadTrustBinding = () => string | undefined;

interface C1CredentialSetup {
  set: (credential: string) => Promise<boolean>;
  pending: () => boolean;
  cancel: () => void;
  available: () => boolean;
}

export const bindAssistantCredentialRead = <
  Runtime extends Pick<AssistantExchangePorts, 'readCredential'>,
>(
  runtime: Runtime | undefined,
  getTrustBinding?: ReadTrustBinding,
): Runtime | undefined => {
  if (!runtime || !getTrustBinding) return runtime;
  return {
    ...runtime,
    readCredential: (scope, recipient) => {
      const binding = getTrustBinding();
      return binding
        ? runtime.readCredential(scope, recipient, binding)
        : Promise.resolve(undefined);
    },
  };
};

export const createAssistantCredentialSetup = ({
  runtime,
  scope,
  getTrustBinding,
  isLive,
  onBegin,
}: {
  runtime?: Pick<AssistantExchangePorts, 'getRecipient'> & {
    credentialSetup?: AssistantCredentialSetup;
  };
  scope: Readonly<AssistantScope>;
  getTrustBinding?: ReadTrustBinding;
  isLive: () => boolean;
  onBegin: () => void;
}): C1CredentialSetup => {
  let changingCredential: AbortController | undefined;
  const set = async (credential: string): Promise<boolean> => {
    const setup = runtime?.credentialSetup;
    const recipient = runtime && getPinnedAssistantRecipient(runtime.getRecipient);
    const trustBinding = getTrustBinding?.();
    if (
      !setup ||
      !recipient ||
      (getTrustBinding && !trustBinding) ||
      changingCredential ||
      !credential.trim()
    ) {
      return false;
    }
    const attempt = new AbortController();
    changingCredential = attempt;
    try {
      onBegin();
      if (
        !(await setup.confirmPresence(
          { ...scope },
          recipient,
          attempt.signal,
          trustBinding,
        ))
      ) {
        return false;
      }
      const currentRecipient = getPinnedAssistantRecipient(runtime.getRecipient);
      if (
        !isLive() ||
        !currentRecipient ||
        !isSameAssistantRecipient(recipient, currentRecipient) ||
        getTrustBinding?.() !== trustBinding ||
        attempt.signal.aborted
      ) {
        return false;
      }
      await setup.writeCredential(
        { ...scope },
        recipient,
        credential,
        attempt.signal,
        trustBinding,
      );
      return isLive();
    } catch {
      return false;
    } finally {
      attempt.abort();
      changingCredential = undefined;
    }
  };

  return {
    set,
    pending: () => changingCredential !== undefined,
    cancel: () => {
      changingCredential?.abort();
    },
    available: () =>
      !!runtime?.credentialSetup && !!getPinnedAssistantRecipient(runtime.getRecipient),
  };
};
