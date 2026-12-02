import { app } from 'electron';
import { PROTOCOL_PREFIX } from './protocol-handler';
import { startApp } from './start-app';
import { applySnapUserDataDir } from './user-data-dir';
import { prepareProfile, recordProfileLock } from './weekly-profile-barrier.main';

const IS_MAC = process.platform === 'darwin';

// Before the single-instance lock, which lives in the userData dir (#11049).
applySnapUserDataDir(app);
prepareProfile(app);

if (!IS_MAC || app.isPackaged) {
  // make it a single instance by closing other instances but allow for dev mode
  // because of https://github.com/electron/electron/issues/14094
  const isLockObtained = app.requestSingleInstanceLock();
  if (!isLockObtained) {
    const hasProtocolUrl = process.argv.some((arg) => arg.startsWith(PROTOCOL_PREFIX));
    if (!hasProtocolUrl) {
      console.log('Another instance is already running. Exiting.');
    }
    // Force immediate exit without waiting for graceful shutdown
    process.exit(0);
  } else {
    recordProfileLock(app);
    console.log('Start app...');
    startApp();
  }
} else {
  startApp();
}
