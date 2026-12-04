import {
  ipcMain,
  session,
  type App,
  type BrowserWindow,
  type IpcMainInvokeEvent,
} from 'electron';
import { realpathSync } from 'node:fs';
import { WEEKLY_PROFILE_BARRIER_CHANNEL } from './weekly-profile-barrier.preload';

let lockedRoot: string | undefined;
let packagedWindow: { win: BrowserWindow; indexUrl: string } | undefined;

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
export const recordProfileLock = (app: App, root: string | null): void => {
  if (!app.isPackaged || !root) return;
  lockedRoot = root;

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
