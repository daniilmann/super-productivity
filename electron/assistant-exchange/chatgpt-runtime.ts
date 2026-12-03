import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeStorage, shell } from 'electron';
import type { AssistantOAuthPort, AssistantProviderTransport } from './dialogue-api';
import {
  ChatGptGrantRejected,
  refreshChatGpt,
  signInChatGpt,
  type ChatGptCredential,
} from './chatgpt-oauth';
import {
  CHATGPT_RECIPIENT,
  postChatGptTurn,
  prepareChatGptTurn,
} from './chatgpt-responses';

interface SavedAccount extends ChatGptCredential {
  binding: string;
  requiresSignIn?: boolean;
}

const writeAtomically = (path: string, data: Buffer | string): void => {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
};

export const createChatGptRuntime = (userData: string): AssistantProviderTransport => {
  const directory = join(userData, 'assistant-chatgpt');
  const inProgress = new Set<string>();
  const rejectedBindings = new Map<string, string>();
  const renewal = new Map<
    string,
    { binding: string; request: Promise<string | undefined> }
  >();
  const canSignIn = (): boolean => {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  };
  const accountPath = (binding: string): string => join(directory, `${binding}.account`);
  const bindingFor = (trust: string | undefined): string | undefined =>
    trust && /^[0-9a-f]{64}$/.test(trust) && canSignIn() ? trust : undefined;

  const read = (key: string): SavedAccount | undefined => {
    try {
      const data = JSON.parse(
        safeStorage.decryptString(readFileSync(accountPath(key))),
      ) as SavedAccount;
      if (
        [
          data.clientId,
          data.subject,
          data.label,
          data.binding,
          data.accessToken,
          data.refreshToken,
        ].every((value) => typeof value === 'string' && value.length > 0) &&
        Number.isFinite(data.expiresAt) &&
        (data.idToken === undefined || typeof data.idToken === 'string') &&
        (data.requiresSignIn === undefined || typeof data.requiresSignIn === 'boolean')
      )
        return data;
    } catch {
      return undefined;
    }
    return undefined;
  };

  const write = (key: string, account: SavedAccount): void => {
    writeAtomically(accountPath(key), safeStorage.encryptString(JSON.stringify(account)));
  };

  const getHostId = (): string => {
    const file = join(directory, 'installation');
    try {
      const hostId = readFileSync(file, 'utf8');
      if (!/^urn:uuid:[0-9a-f-]{36}$/.test(hostId))
        throw new Error('Invalid installation ID');
      return hostId;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const hostId = `urn:uuid:${randomUUID()}`;
      writeAtomically(file, hostId);
      return hostId;
    }
  };

  const requiresSignIn = (key: string, account: SavedAccount): boolean =>
    account.requiresSignIn === true || rejectedBindings.get(key) === account.binding;

  const activeAccount = (key: string): SavedAccount | undefined => {
    if (inProgress.has(key)) return undefined;
    const account = read(key);
    return account && !requiresSignIn(key, account) ? account : undefined;
  };

  const oauth: AssistantOAuthPort = {
    canSignIn: (trust) => !!bindingFor(trust),
    getAccount: (trust) => {
      const key = bindingFor(trust);
      const account = key ? activeAccount(key) : undefined;
      return account && { binding: account.binding, label: account.label };
    },
    signIn: async (getTrust, lifetime) => {
      const key = bindingFor(getTrust());
      if (!key || inProgress.has(key) || lifetime.aborted) return false;
      inProgress.add(key);
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const signal = AbortSignal.any([lifetime, AbortSignal.timeout(180_000)]);
        const saved = read(key);
        // C1 offers sign-in for a rejected grant and account switching for an active grant.
        const registration = saved && requiresSignIn(key, saved) ? saved : undefined;
        const account = await signInChatGpt({
          registration,
          hostId: getHostId(),
          open: (url) => shell.openExternal(url),
          signal,
        });
        if (signal.aborted || key !== bindingFor(getTrust())) return false;
        if (!registration && account.clientId === saved?.clientId) return false;
        write(key, { ...account, binding: randomUUID() });
        rejectedBindings.delete(key);
        return true;
      } catch {
        return false;
      } finally {
        inProgress.delete(key);
      }
    },
  };

  const rotate = async (
    key: string,
    account: SavedAccount,
  ): Promise<string | undefined> => {
    try {
      const rotated = await refreshChatGpt(account, AbortSignal.timeout(15_000));
      if (read(key)?.binding !== account.binding) return undefined;
      write(key, { ...rotated, binding: account.binding });
      return inProgress.has(key) ? undefined : rotated.accessToken;
    } catch (error) {
      if (read(key)?.binding !== account.binding) return undefined;
      if (error instanceof ChatGptGrantRejected) {
        rejectedBindings.set(key, account.binding);
        try {
          write(key, { ...account, requiresSignIn: true });
        } catch {
          // Keep the grant blocked in this process even when storage is unavailable.
        }
        return undefined;
      }
      return !inProgress.has(key) && account.expiresAt > Date.now()
        ? account.accessToken
        : undefined;
    }
  };

  const readCredential: AssistantProviderTransport['readCredential'] = async (
    _scope,
    recipient,
    trust,
  ) => {
    const key = bindingFor(trust);
    if (!key || recipient.url !== CHATGPT_RECIPIENT.url) return undefined;
    const account = activeAccount(key);
    if (!account) return undefined;
    if (account.expiresAt > Date.now() + 60_000) return account.accessToken;
    // A newer preview may supersede the original while its grant is rotating.
    const pending = renewal.get(key);
    if (pending?.binding === account.binding) return pending.request;
    const rotation = { binding: account.binding, request: rotate(key, account) };
    renewal.set(key, rotation);
    try {
      return await rotation.request;
    } finally {
      if (renewal.get(key) === rotation) renewal.delete(key);
    }
  };

  return {
    getRecipient: () => CHATGPT_RECIPIENT,
    readCredential,
    oauth,
    prepareTurn: prepareChatGptTurn,
    post: postChatGptTurn,
  };
};
