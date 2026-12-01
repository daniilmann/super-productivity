import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { app } from 'electron';
import type {
  AssistantExchangePorts,
  AssistantRecipient,
  AssistantScope,
} from './consent-broker';
import type { AssistantRuntime } from './host';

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
  scope: Readonly<AssistantScope>,
  recipient: Readonly<AssistantRecipient>,
): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        scope.profileId,
        scope.generation,
        recipient.providerId,
        recipient.model,
        recipient.url,
        recipient.method,
      ]),
    )
    .digest('hex');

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

export const createMacAssistantRuntime = (
  transport: Omit<AssistantExchangePorts, 'readCredential'>,
): AssistantRuntime | undefined => {
  const native = loadKeychain();
  if (!native) {
    return undefined;
  }
  const attempts = new WeakMap<AbortSignal, { account: string; token: object }>();

  return {
    ...transport,
    readCredential: (scope, recipient) => {
      const bytes = native.readCredential(getScopeDigest(scope, recipient));
      try {
        return Promise.resolve(bytes?.toString('utf8'));
      } finally {
        bytes?.fill(0);
      }
    },
    credentialSetup: {
      confirmPresence: (scope, recipient, signal) =>
        new Promise((resolve) => {
          if (signal.aborted || attempts.has(signal)) {
            resolve(false);
            return;
          }
          const account = getScopeDigest(scope, recipient);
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
      writeCredential: (scope, recipient, credential, signal) => {
        const attempt = attempts.get(signal);
        if (
          signal.aborted ||
          !attempt ||
          attempt.account !== getScopeDigest(scope, recipient)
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
