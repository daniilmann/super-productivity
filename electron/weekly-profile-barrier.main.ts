import {
  ipcMain,
  session,
  type App,
  type BrowserWindow,
  type IpcMainInvokeEvent,
} from 'electron';
import { mkdirSync, realpathSync } from 'node:fs';
import { resolveUserDataDirOverride } from './user-data-dir';
import { WEEKLY_PROFILE_BARRIER_CHANNEL } from './weekly-profile-barrier.preload';

let preparedRoot: string | undefined;
let lockedRoot: string | undefined;
let packagedWindow: { win: BrowserWindow; indexUrl: string } | undefined;

export const prepareProfile = (app: App): void => {
  const override = resolveUserDataDirOverride(process.argv);
  if (override) app.setPath('userData', override);
  if (!app.isPackaged) return;

  try {
    const root = app.getPath('userData');
    mkdirSync(root, { recursive: true });
    const canonicalRoot = realpathSync.native(root);
    app.setPath('userData', canonicalRoot);
    app.setPath('sessionData', canonicalRoot);
    preparedRoot = canonicalRoot;
  } catch {
    if (process.platform === 'darwin') {
      throw new Error('Could not prepare the packaged app profile');
    }
  }
};

export const bindWeeklyProfileWindow = (win: BrowserWindow, indexUrl?: string): void => {
  packagedWindow = indexUrl ? { win, indexUrl } : undefined;
};

const isAllowedDocument = ({ sender, senderFrame }: IpcMainInvokeEvent): boolean => {
  if (!packagedWindow || packagedWindow.win.isDestroyed() || sender.isDestroyed()) {
    return false;
  }
  if (
    sender !== packagedWindow.win.webContents ||
    !senderFrame ||
    senderFrame !== sender.mainFrame
  ) {
    return false;
  }

  const url = new URL(senderFrame.url);
  url.hash = '';
  return url.href === packagedWindow.indexUrl;
};

// The main entry calls this only after requestSingleInstanceLock() succeeds.
export const recordProfileLock = (app: App): void => {
  if (!app.isPackaged || !preparedRoot) return;
  lockedRoot = preparedRoot;

  ipcMain.handle(WEEKLY_PROFILE_BARRIER_CHANNEL, (event, ...args: unknown[]): boolean => {
    if (args.length || !lockedRoot || !app.hasSingleInstanceLock()) return false;
    try {
      if (!isAllowedDocument(event) || event.sender.session !== session.defaultSession) {
        return false;
      }
      const storagePath = event.sender.session.storagePath;
      return storagePath !== null && realpathSync.native(storagePath) === lockedRoot;
    } catch {
      return false;
    }
  });
};
