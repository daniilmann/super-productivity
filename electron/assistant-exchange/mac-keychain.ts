import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { app } from 'electron';
import type { AssistantExchangePorts, AssistantRecipient } from './consent-broker';
import type { AssistantRuntime } from './host';
import { jcs, sha256 } from './kr-format';
import type { KrLine } from './kr-host-protocol';
import type { KrAttestation } from './kr-pair';
import { krKeychainAccount } from './kr-profile';
import type { KrProfilePresencePort } from './kr-profile';

interface NativeKeychain {
  readCredential: (account: string) => Buffer | undefined;
  beginPresence: (
    account: string,
    reply: (approved: boolean) => void,
  ) => object | undefined;
  cancelPresence: (token: object) => void;
  writeCredential: (token: object, bytes: Buffer) => boolean;
}

const getScopeDigest = (
  recipient: Readonly<AssistantRecipient>,
  trustBinding?: string,
): string | undefined =>
  trustBinding && /^[0-9a-f]{64}$/.test(trustBinding)
    ? sha256(jcs(['planner-assistant-provider-v2', trustBinding, recipient]))
    : undefined;

const loadKeychain = (): NativeKeychain | undefined => {
  if (process.platform !== 'darwin' || process.type !== 'browser' || !app.isPackaged) {
    return undefined;
  }
  try {
    // The artifact is part of the installed app and its location is fixed in main.
    return createRequire(__filename)(
      join(process.resourcesPath, 'assistant-keychain.node'),
    ) as NativeKeychain;
  } catch {
    return undefined;
  }
};

export const createMacAssistantRuntime = <
  Transport extends Pick<AssistantExchangePorts, 'getRecipient'>,
>(
  transport: Transport,
):
  | (Transport & Pick<AssistantRuntime, 'readCredential' | 'credentialSetup'>)
  | undefined => {
  const native = loadKeychain();
  if (!native) {
    return undefined;
  }
  const attempts = new WeakMap<AbortSignal, { account: string; token: object }>();

  return {
    ...transport,
    readCredential: (_scope, recipient, trustBinding) => {
      const account = getScopeDigest(recipient, trustBinding);
      if (!account) return Promise.resolve(undefined);
      const bytes = native.readCredential(account);
      try {
        return Promise.resolve(bytes?.toString('utf8'));
      } finally {
        bytes?.fill(0);
      }
    },
    credentialSetup: {
      confirmPresence: (_scope, recipient, signal, trustBinding) =>
        new Promise((resolve) => {
          const account = getScopeDigest(recipient, trustBinding);
          if (!account || signal.aborted || attempts.has(signal)) {
            resolve(false);
            return;
          }
          const token = native.beginPresence(account, (approved) => {
            resolve(approved);
          });
          if (!token) {
            resolve(false);
            return;
          }
          attempts.set(signal, { account, token });
          signal.addEventListener(
            'abort',
            () => {
              attempts.delete(signal);
              native.cancelPresence(token);
              resolve(false);
            },
            { once: true },
          );
        }),
      writeCredential: (_scope, recipient, credential, signal, trustBinding) => {
        const attempt = attempts.get(signal);
        if (
          signal.aborted ||
          !attempt ||
          attempt.account !== getScopeDigest(recipient, trustBinding)
        ) {
          throw new Error('Assistant credential unavailable');
        }
        attempts.delete(signal);
        const bytes = Buffer.from(credential, 'utf8');
        try {
          if (!native.writeCredential(attempt.token, bytes)) {
            throw new Error('Assistant credential unavailable');
          }
        } finally {
          bytes.fill(0);
        }
      },
    },
  };
};

export const createMacKrProfilePresence = (): KrProfilePresencePort | undefined => {
  const native = loadKeychain();
  if (!native) return undefined;
  return {
    read: (account) => native.readCredential(account),
    save: async (account, bytes, signal, recheck) => {
      const isLive = (): boolean => !signal.aborted;
      if (!isLive()) return false;
      let cancel: (() => void) | undefined;
      let token: object | undefined;
      try {
        const approved = await new Promise<boolean>((resolve) => {
          token = native.beginPresence(account, resolve);
          if (!token) {
            resolve(false);
            return;
          }
          cancel = () => {
            if (token) native.cancelPresence(token);
            resolve(false);
          };
          signal.addEventListener('abort', cancel, { once: true });
        });
        return (
          !!token &&
          approved &&
          isLive() &&
          (await recheck()) &&
          isLive() &&
          native.writeCredential(token, bytes)
        );
      } finally {
        if (cancel) signal.removeEventListener('abort', cancel);
        if (token) native.cancelPresence(token);
      }
    },
  };
};

/** PKCS#8 Ed25519 item provisioned under the independent registry's signer binding. */
export const createMacKrAttestation = (
  line: KrLine,
  signerId: string,
  publicKeySpki: string,
): KrAttestation | undefined => {
  const native = loadKeychain();
  if (!native) return undefined;
  const account = sha256(jcs(['planner-kr-attestation-v1', line, signerId]));
  return {
    signerId,
    sign: (payload) => {
      const bytes =
        native.readCredential(krKeychainAccount(publicKeySpki)) ??
        native.readCredential(account);
      if (!bytes) return undefined;
      try {
        const key = createPrivateKey({ key: bytes, format: 'der', type: 'pkcs8' });
        if (
          key.asymmetricKeyType !== 'ed25519' ||
          createPublicKey(key)
            .export({ format: 'der', type: 'spki' })
            .toString('base64') !== publicKeySpki
        ) {
          return undefined;
        }
        return sign(null, payload, key).toString('base64');
      } catch {
        return undefined;
      } finally {
        bytes.fill(0);
      }
    },
  };
};
