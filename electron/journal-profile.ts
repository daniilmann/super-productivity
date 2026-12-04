import type { App, Session, WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isAppOriginUrl } from './navigation-guard';
import { IPC } from './shared-with-frontend/ipc-events.const';

type JournalSession = Pick<Session, 'getStoragePath' | 'isPersistent'>;
export type GetJournalProfileOwnership = (
  session: JournalSession | undefined,
) => string | null;

export const registerJournalProfileOwnershipHandler = (
  contents: WebContents,
  packagedEntryUrl: string | null,
  getRendererOwnership: GetJournalProfileOwnership,
): void => {
  contents.ipc.handle(IPC.GET_JOURNAL_PROFILE_OWNERSHIP, (event, ...args: unknown[]) => {
    const frame = event.senderFrame;
    if (!packagedEntryUrl || args.length || !frame || frame !== contents.mainFrame) {
      return null;
    }
    // Angular's hash routing normalizes index.html to the packaged entry directory.
    if (
      !isAppOriginUrl(frame.url, packagedEntryUrl) &&
      !isAppOriginUrl(frame.url, new URL('.', packagedEntryUrl).href)
    ) {
      return null;
    }
    return getRendererOwnership(contents.session);
  });
};

export const prepareJournalProfile = ({
  app,
  argv,
  getDefaultSession,
}: {
  app: Pick<App, 'getPath' | 'setPath' | 'requestSingleInstanceLock'> &
    Partial<Pick<App, 'isPackaged'>>;
  argv: readonly string[];
  getDefaultSession: () => JournalSession | undefined;
}): {
  hasSingleInstanceLock: boolean;
  lockedPath: string | null;
  getRendererOwnership: GetJournalProfileOwnership;
} => {
  const explicitDir = resolveExplicitUserDataDir(argv);
  if (explicitDir !== undefined || app.isPackaged) {
    try {
      const directory = explicitDir !== undefined ? explicitDir : app.getPath('userData');
      mkdirSync(directory, { recursive: true });
      const profile = realpathSync.native(directory);
      app.setPath('userData', profile);
      app.setPath('sessionData', profile);
    } catch {
      if (explicitDir !== undefined) {
        throw new Error('Could not set the requested user data directory');
      }
      if (process.platform === 'darwin') {
        throw new Error('Could not prepare the packaged app profile');
      }
    }
  }

  const userData = app.getPath('userData');
  const hasSingleInstanceLock = app.requestSingleInstanceLock();
  // Electron creates the implicit directory when taking the lock.
  const lockedPath = hasSingleInstanceLock ? getCanonicalPath(userData) : null;
  const proof = lockedPath ? randomUUID() : null;

  return {
    hasSingleInstanceLock,
    lockedPath,
    getRendererOwnership: (rendererSession) => {
      try {
        if (
          !lockedPath ||
          !rendererSession ||
          rendererSession !== getDefaultSession() ||
          !rendererSession.isPersistent() ||
          getCanonicalPath(app.getPath('userData')) !== lockedPath ||
          getCanonicalPath(app.getPath('sessionData')) !== lockedPath ||
          getCanonicalPath(rendererSession.getStoragePath()) !== lockedPath
        ) {
          return null;
        }
        return proof;
      } catch {
        return null;
      }
    },
  };
};

const getCanonicalPath = (directory: string | null): string | null => {
  if (!directory || !isAbsolute(directory)) return null;
  try {
    return realpathSync.native(directory);
  } catch {
    return null;
  }
};

const USER_DATA_DIR_PREFIX = '--user-data-dir=';

export const resolveUserDataDirOverride = (argv: readonly string[]): string | undefined =>
  argv.reduce<string | undefined>((dir, arg) => {
    const candidate = arg.startsWith(USER_DATA_DIR_PREFIX)
      ? arg.slice(USER_DATA_DIR_PREFIX.length).trim()
      : '';
    if (!isAbsolute(candidate)) return dir;
    const trimmed = candidate.replace(/[\/\\]+$/, '');
    return isAbsolute(trimmed) ? trimmed : candidate;
  }, undefined);

export const resolveExplicitUserDataDir = (
  argv: readonly string[],
): string | undefined => {
  let directory: string | undefined;
  for (const arg of argv) {
    if (arg.startsWith(USER_DATA_DIR_PREFIX)) {
      directory = arg.slice(USER_DATA_DIR_PREFIX.length).trim();
    }
  }
  return directory;
};

export const guardWindowCreation = <T>(
  create: () => Promise<T>,
): (() => Promise<T | undefined>) => {
  let pending = false;
  return async () => {
    if (pending) return undefined;
    pending = true;
    try {
      return await create();
    } finally {
      pending = false;
    }
  };
};
