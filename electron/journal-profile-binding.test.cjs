const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

require('ts-node/register/transpile-only');

const { prepareJournalProfile } = require('./journal-profile.ts');

// Internal, main-process contract:
// prepareJournalProfile(options: {
//   app: Pick<App, 'getPath' | 'setPath' | 'requestSingleInstanceLock'>;
//   argv: readonly string[];
//   getDefaultSession: () => JournalSession | undefined;
// }): {
//   hasSingleInstanceLock: boolean;
//   getRendererOwnership(session: JournalSession | undefined): string | null;
// }
// JournalSession = Pick<Session, 'getStoragePath' | 'isPersistent'>.
// The return value of getRendererOwnership is the entire renderer payload.
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const makePlatform = (t, { lockGranted = true } = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-journal-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const selected = path.join(root, 'profile');
  fs.mkdirSync(selected);
  const profile = fs.realpathSync.native(selected);
  const argv = ['electron', '.', `--user-data-dir=${selected}${path.sep}.`];
  const calls = [];
  // The fake app has its usual defaults until the selected paths are installed.
  const effective = { userData: root, sessionData: root };
  let storagePath;
  const app = {
    getName: () => 'superProductivity',
    getPath: (name) => effective[name],
    setPath: (name, value) => {
      effective[name] = value;
      calls.push(['setPath', name, value]);
    },
    requestSingleInstanceLock: () => {
      calls.push(['lock', effective.userData, effective.sessionData]);
      return lockGranted;
    },
  };
  // This is the one persistent Session that the normal window will reuse.
  const session = {
    isPersistent: () => true,
    getStoragePath: () => storagePath,
  };
  const getDefaultSession = () => {
    assert.ok(storagePath, 'Electron only exposes the default session after ready');
    return session;
  };

  return {
    options: { app, argv, getDefaultSession },
    markReady: () => {
      storagePath = effective.sessionData;
    },
    profile,
    effective,
    session,
    calls,
  };
};

const assertProfileInstalledBeforeLock = ({ calls, profile }) => {
  const locks = calls.filter(([action]) => action === 'lock');
  assert.deepEqual(locks, [['lock', profile, profile]]);
  const writes = calls.filter(([action]) => action === 'setPath');
  assert.deepEqual(
    writes.slice().sort((left, right) => left[1].localeCompare(right[1])),
    [
      ['setPath', 'sessionData', profile],
      ['setPath', 'userData', profile],
    ],
  );
  assert.ok(writes.every((write) => calls.indexOf(write) < calls.indexOf(locks[0])));
};

test('prepares one canonical profile before acquiring ownership and reuses its session', (t) => {
  const platform = makePlatform(t);
  const binding = prepareJournalProfile(platform.options);

  assertProfileInstalledBeforeLock(platform);
  assert.equal(binding.hasSingleInstanceLock, true);

  platform.markReady();
  const proof = binding.getRendererOwnership(platform.session);
  assert.match(proof, UUID_V4);
  assert.equal(binding.getRendererOwnership(platform.session), proof);
  assertProfileInstalledBeforeLock(platform);
});

test('macOS main installs the selected profile and acquires ownership before starting', (t) => {
  const platform = makePlatform(t);
  const { app, argv, getDefaultSession } = platform.options;
  const mainPath = require.resolve('./main.ts');
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalArgv = process.argv;
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (request, parent, isMain) {
    if (parent?.filename === mainPath) {
      if (request === 'electron') {
        return {
          app,
          session: {
            get defaultSession() {
              return getDefaultSession();
            },
          },
        };
      }
      if (request === './protocol-handler') {
        return { PROTOCOL_PREFIX: 'sp:' };
      }
      if (request === './start-app') {
        return { startApp: () => platform.calls.push(['start']) };
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  });
  t.mock.method(process, 'exit', () => assert.fail('The valid startup must continue'));
  try {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    process.argv = argv;
    require(mainPath);
  } finally {
    process.argv = originalArgv;
    Object.defineProperty(process, 'platform', originalPlatform);
    delete require.cache[mainPath];
  }

  assertProfileInstalledBeforeLock(platform);
  assert.deepEqual(platform.calls.slice(-2), [
    ['lock', platform.profile, platform.profile],
    ['start'],
  ]);
});

test('a normal lock refusal leaves renderer ownership closed', (t) => {
  const platform = makePlatform(t, { lockGranted: false });
  const binding = prepareJournalProfile(platform.options);

  platform.markReady();
  assert.equal(binding.hasSingleInstanceLock, false);
  assert.equal(binding.getRendererOwnership(platform.session), null);
});

test('a missing or different renderer session leaves ownership closed', (t) => {
  const platform = makePlatform(t);
  const binding = prepareJournalProfile(platform.options);
  platform.markReady();

  assert.equal(binding.getRendererOwnership(undefined), null);
  assert.equal(binding.getRendererOwnership({ ...platform.session }), null);
});

test('a session without a known persistent storage path leaves ownership closed', (t) => {
  const platform = makePlatform(t);
  platform.session.getStoragePath = () => null;
  const binding = prepareJournalProfile(platform.options);
  platform.markReady();

  assert.equal(binding.getRendererOwnership(platform.session), null);
});

test('a persistent session outside the selected profile leaves ownership closed', (t) => {
  const platform = makePlatform(t);
  const defaultPath = platform.effective.sessionData;
  platform.session.getStoragePath = () => defaultPath;
  const binding = prepareJournalProfile(platform.options);
  platform.markReady();

  assert.equal(binding.hasSingleInstanceLock, true);
  assert.equal(binding.getRendererOwnership(platform.session), null);
});

test('a change in the effective app profile invalidates a previous proof', (t) => {
  const platform = makePlatform(t);
  const defaultPath = platform.effective.userData;
  const binding = prepareJournalProfile(platform.options);
  platform.markReady();

  assert.match(binding.getRendererOwnership(platform.session), UUID_V4);
  platform.effective.userData = defaultPath;
  assert.equal(binding.getRendererOwnership(platform.session), null);
});
