import type { App } from 'electron';
import { isAbsolute, join } from 'path';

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

/**
 * The snap userData dir: $SNAP_USER_COMMON, which survives refreshes, instead
 * of the per-revision $SNAP_USER_DATA default. Undefined outside snap and when
 * a valid `--user-data-dir` override is passed.
 */
export const resolveSnapUserDataDir = ({
  argv,
  env,
  platform,
  appName,
}: {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  appName: string;
}): string | undefined => {
  if (resolveUserDataDirOverride(argv)) {
    return undefined;
  }
  if (platform === 'linux' && env.SNAP && env.SNAP_USER_COMMON) {
    return join(env.SNAP_USER_COMMON, '.config', appName);
  }
  return undefined;
};

/**
 * Must run before `app.requestSingleInstanceLock()`: Electron creates the
 * singleton lock in the userData dir current at that call. Locking first put
 * it in the per-revision snap dir while IndexedDB lives in the common dir, so
 * instances of two snap revisions did not exclude each other and both opened
 * the same LevelDB (#11049).
 */
export const applySnapUserDataDir = (app: App): void => {
  const dir = resolveSnapUserDataDir({
    argv: process.argv,
    env: process.env,
    platform: process.platform,
    appName: app.getName(),
  });
  if (dir) {
    app.setPath('userData', dir);
    app.setAppLogsPath();
  }
};
