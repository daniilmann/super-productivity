const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdirSync, mkdtempSync, realpathSync, rmSync } = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join, sep } = require('node:path');
const { setImmediate } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');

require('ts-node').register({ transpileOnly: true, preferTsExts: true });

const noop = () => {};

class TestWindow extends EventEmitter {
  constructor() {
    super();
    const handlers = new Map();
    const contents = Object.assign(new EventEmitter(), {
      mainFrame: { url: '', detached: false },
      setWindowOpenHandler: noop,
      isDestroyed: () => this.isDestroyed(),
      ipc: Object.assign(new EventEmitter(), {
        handle: (channel, handler) => {
          assert.ok(!handlers.has(channel), `Duplicate handler for ${channel}`);
          handlers.set(channel, handler);
        },
      }),
    });
    this.webContents = contents;
    this.invoke = (channel, ...args) => {
      const handler = handlers.get(channel);
      assert.ok(handler, `Missing handler for ${channel}`);
      return handler({ sender: contents, senderFrame: contents.mainFrame }, ...args);
    };
  }

  async loadFile(file) {
    const contents = this.webContents;
    const url = pathToFileURL(file).href;
    contents.emit('did-start-navigation', {
      url,
      isMainFrame: true,
      isSameDocument: false,
    });
    contents.mainFrame.url = url;
    contents.emit('did-frame-navigate', {}, url, 200, 'OK', true);
  }

  show() {}

  isDestroyed() {
    return this.destroyed === true;
  }

  destroy() {
    if (this.isDestroyed()) return;
    this.destroyed = true;
    this.webContents.emit('destroyed');
    this.emit('closed');
  }
}

const launch = async (t, useSeparateProfile) => {
  const tmp = mkdtempSync(join(tmpdir(), 'sp-assistant-startup-'));
  const root = realpathSync.native(tmp);
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const stock = join(root, 'stock');
  const separate = join(root, 'separate');
  mkdirSync(stock);
  const paths = { userData: stock, sessionData: stock };
  const locks = [];
  const ipcHandlers = new Map();
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: (channel, handler) => {
      assert.ok(!ipcHandlers.has(channel), `Duplicate handler for ${channel}`);
      ipcHandlers.set(channel, handler);
    },
  });
  const parent = new TestWindow();
  const children = [];
  t.after(() => parent.destroy());

  let ready = false;
  const app = Object.assign(new EventEmitter(), {
    isReady: () => ready,
    isPackaged: true,
    hasSingleInstanceLock: () => true,
    getName: () => 'superProductivity',
    getPath: (name) => paths[name],
    setPath: (name, value) => (paths[name] = value),
    requestSingleInstanceLock: () => {
      locks.push({ ...paths });
      return true;
    },
    commandLine: { appendSwitch: noop, hasSwitch: () => false },
  });
  const electron = {
    app,
    ipcMain,
    powerMonitor: new EventEmitter(),
    protocol: { registerSchemesAsPrivileged: noop },
    session: {
      defaultSession: { setSpellCheckerEnabled: noop },
      fromPartition: () => ({
        setPermissionCheckHandler: noop,
        setPermissionRequestHandler: noop,
        webRequest: { onBeforeRequest: noop },
      }),
    },
    BrowserWindow: class extends TestWindow {
      constructor(options) {
        super();
        assert.equal(options.parent, parent);
        children.push(this);
      }
    },
  };
  // Keep the startup, loader and C1 IPC real while replacing unrelated main-process I/O.
  const startupStubs = {
    './protocol-handler': {
      PROTOCOL_PREFIX: 'sp:',
      initializeProtocolHandling: noop,
    },
    './ipc-handler': { initIpcInterfaces: noop },
    './plugin-oauth': { initPluginOAuth: noop },
    './debug': { initDebug: noop },
    './backup': { initBackupAdapter: noop },
    './local-file-sync': { initLocalFileSyncAdapter: noop },
    './full-screen-blocker': { initFullScreenBlocker: noop },
    './launcher-shortcuts': { initLauncherShortcuts: noop },
    './indicator': {},
    './various-shared': {},
    './main-window': {
      createWindow: async () => {
        assert.ok(ready, 'The main window is created after Electron is ready');
        await parent.loadFile(join(__dirname, '../.tmp/angular-dist/browser/index.html'));
        return parent;
      },
      getIsAppReady: () => false,
    },
    './idle-time-handler': { IdleTimeHandler: class {} },
    './shared-with-frontend/lazy-set-interval': { lazySetInterval: () => noop },
    './power-monitor-handlers': { initPowerMonitorHandlers: noop },
    './task-widget/task-widget': {},
    'electron-dl': noop,
  };
  const mainPath = require.resolve('./main.ts');
  const startPath = require.resolve('./start-app.ts');
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (request, parentModule, isMain) {
    if (request === 'electron') return electron;
    if (request === 'electron-log/main') {
      return { initialize: noop, info: noop, log: noop, warn: noop };
    }
    if (request.endsWith('assistant-keychain.node')) {
      assert.equal(request, join(root, 'assistant-keychain.node'));
      return { readCredential: () => undefined }; // Empty synthetic Keychain.
    }
    if (
      (parentModule?.filename === mainPath || parentModule?.filename === startPath) &&
      Object.hasOwn(startupStubs, request)
    ) {
      return startupStubs[request];
    }
    return originalLoad.call(this, request, parentModule, isMain);
  });
  t.mock.method(process, 'exit', () => assert.fail('Test startup must continue'));
  t.mock.method(globalThis, 'fetch', () => assert.fail('Test must remain offline'));

  const cached = new Set(Object.keys(require.cache));
  t.after(() => {
    for (const file of Object.keys(require.cache)) {
      if (file.startsWith(`${__dirname}${sep}`) && !cached.has(file))
        delete require.cache[file];
    }
  });
  const argv = ['electron', '.', '--disable-tray'];
  if (useSeparateProfile) argv.push(`--user-data-dir=${separate}`);
  for (const [name, value] of Object.entries({
    argv,
    platform: 'darwin',
    type: 'browser',
    resourcesPath: root,
  })) {
    const previous = Object.getOwnPropertyDescriptor(process, name);
    Object.defineProperty(process, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(process, name, previous);
      else delete process[name];
    });
  }

  const processEvents = ['exit', 'uncaughtException'];
  const originalListeners = processEvents.map((event) => process.listeners(event));
  try {
    require(mainPath);
  } finally {
    // Electron owns these listeners for its lifetime. Each test simulates a fresh launch.
    processEvents.forEach((event, index) => {
      for (const listener of process.listeners(event)) {
        if (!originalListeners[index].includes(listener)) process.off(event, listener);
      }
    });
  }

  assert.deepEqual([...ipcHandlers.keys()], ['WEEKLY_PROFILE_BARRIER']);
  const barrier = ipcHandlers.get('WEEKLY_PROFILE_BARRIER');
  assert.equal(typeof barrier, 'function');
  assert.equal(
    barrier({ sender: parent.webContents, senderFrame: parent.webContents.mainFrame }, 'unexpected'),
    false,
    'The registered barrier rejects unexpected arguments',
  );

  const expected = useSeparateProfile ? separate : stock;
  assert.deepEqual(locks, [{ userData: expected, sessionData: expected }]);
  ready = true;
  app.emit('ready');
  await setImmediate();

  const opened = await parent.invoke('assistant-plugin:request-open');
  const setup = await children[0]?.invoke('assistant-exchange:c1', 'profile-state');
  return { opened, setup, children };
};

test('packaged startup opens C1 setup in the stock profile', async (t) => {
  const { opened, setup, children } = await launch(t, false);

  assert.equal(opened, true);
  assert.deepEqual(setup, { admitted: false, setupOnly: true });
  assert.equal(children.length, 1);
});

test('packaged startup denies C1 setup in the profile selected before the lock', async (t) => {
  const { opened, setup, children } = await launch(t, true);

  assert.equal(
    setup,
    undefined,
    'A separate user-data directory must not expose C1 setup',
  );
  assert.equal(opened, false);
  assert.equal(children.length, 0);
});
