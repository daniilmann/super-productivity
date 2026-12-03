import type { App, Session, WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isAppOriginUrl } from './navigation-guard';
import { IPC } from './shared-with-frontend/ipc-events.const';
import { resolveExplicitUserDataDir } from './user-data-dir';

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
  app: Pick<App, 'getPath' | 'setPath' | 'requestSingleInstanceLock'>;
  argv: readonly string[];
  getDefaultSession: () => JournalSession | undefined;
}): {
  hasSingleInstanceLock: boolean;
  getRendererOwnership: GetJournalProfileOwnership;
} => {
  const explicitDir = resolveExplicitUserDataDir(argv);
  if (explicitDir !== undefined) {
    try {
      mkdirSync(explicitDir, { recursive: true });
      const profile = realpathSync.native(explicitDir);
      app.setPath('userData', profile);
      app.setPath('sessionData', profile);
    } catch {
      throw new Error('Could not set the requested user data directory');
    }
  }

  const userData = app.getPath('userData');
  const hasSingleInstanceLock = app.requestSingleInstanceLock();
  // Electron creates the implicit directory when taking the lock.
  const lockedPath = hasSingleInstanceLock ? getCanonicalPath(userData) : null;
  const proof = lockedPath ? randomUUID() : null;

  return {
    hasSingleInstanceLock,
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
