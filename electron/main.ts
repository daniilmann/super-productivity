import { app, session } from 'electron';
import { PROTOCOL_PREFIX } from './protocol-handler';
import { startApp } from './start-app';
import { prepareJournalProfile } from './journal-profile';
import { applySnapUserDataDir } from './user-data-dir';
import { recordProfileLock } from './weekly-profile-barrier.main';

// Before the single-instance lock, which lives in the userData dir (#11049).
applySnapUserDataDir(app);

const profile = prepareJournalProfile({
  app,
  argv: process.argv,
  getDefaultSession: () => session.defaultSession,
});

if (!profile.hasSingleInstanceLock) {
  const hasProtocolUrl = process.argv.some((arg) => arg.startsWith(PROTOCOL_PREFIX));
  if (!hasProtocolUrl) {
    console.log('Another instance is already running. Exiting.');
  }
  process.exit(0);
}
recordProfileLock(app, profile.lockedPath);
startApp(profile.getRendererOwnership, profile.stockUserData);
