// After npm run electron:build, launch this file with the local Electron executable.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtempSync } = require('node:fs');
const { readFile, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { app, BrowserWindow, session } = require('electron');
const { zipSync, strToU8 } = require('fflate');
const { createAssistantExchange } = require('../../electron/assistant-exchange/host');
const {
  createAssistantPluginArchiveVerifier,
  verifyAssistantPluginArchive,
} = require('../../electron/assistant-exchange/plugin-archive');
const {
  createPackagedAssistantPluginEntry,
} = require('../../electron/assistant-exchange/plugin-entry');
const {
  installAssistantPluginEntry,
  registerAssistantPluginScheme,
} = require('../../electron/assistant-exchange/plugin-loader');

const profilePath = mkdtempSync(join(tmpdir(), 'assistant-plugin-loader-'));
app.setPath('userData', profilePath);
app.setPath('sessionData', profilePath);
app.setPath('logs', profilePath);
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('proxy-server', 'http://127.0.0.1:9');
app.commandLine.appendSwitch('proxy-bypass-list', '<-loopback>');
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
registerAssistantPluginScheme();
app.on('window-all-closed', () => undefined);

const buildZip = (title) =>
  zipSync({
    'manifest.json': strToU8('{"id":"sp-telos"}'),
    'index.html': strToU8('<title>Manual Telos</title>'),
    'assistant.html': strToU8(
      `<!doctype html><title>${title}</title><button>Open C1</button><script src="/assistant/ui.js"></script>`,
    ),
    'assistant/ui.js': strToU8(
      `document.body.dataset.loaded = 'archive script';` +
        `document.querySelector('button').onclick = () => window.assistantPlugin.openConsent();`,
    ),
  });

const scopeChanges = new Set();
const initialScope = { profileId: 'synthetic-profile', generation: 1 };
let scope = initialScope;
const profile = {
  getActiveScope: () => scope,
  onScopeChanged: (listener) => {
    scopeChanges.add(listener);
    return () => scopeChanges.delete(listener);
  },
};
const changeScope = (next) => {
  scope = next;
  for (const listener of scopeChanges) {
    listener();
  }
};

const visibleTrustedChildren = (parent) =>
  parent.getChildWindows().filter((child) => child.isVisible());

const createProbeSession = async () => {
  const parentSession = session.fromPartition('assistant-loader-test-parent');
  const probePreload = join(profilePath, 'probe-preload.cjs');
  await writeFile(
    probePreload,
    `const { contextBridge, ipcRenderer } = require('electron');
     contextBridge.exposeInMainWorld('probeConsent', () =>
       ipcRenderer.invoke('assistant-plugin:open-consent').catch(() => false));`,
  );
  parentSession.registerPreloadScript({ type: 'frame', filePath: probePreload });
};

const createParent = async () => {
  const parentSession = session.fromPartition('assistant-loader-test-parent');
  const parent = new BrowserWindow({
    show: false,
    webPreferences: {
      session: parentSession,
      preload: join(__dirname, '../../electron/preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
    },
  });
  parent.webContents.ipc.handle('JIRA_REGISTER_CAPABILITY', () => null);
  const markup = `<button onclick="this.textContent='Manual OK'">Manual</button>`;
  await parent.loadURL(`data:text/html;base64,${Buffer.from(markup).toString('base64')}`);
  return parent;
};

const assertManual = async (parent) => {
  assert.equal(
    await parent.webContents.executeJavaScript(`
      document.querySelector('button').click();
      document.querySelector('button').textContent;
    `),
    'Manual OK',
  );
};

const run = async () => {
  assert.equal(app.commandLine.hasSwitch('no-sandbox'), false);
  await createProbeSession();
  const archivePath = join(profilePath, 'host-owned.zip');
  const approved = buildZip('Verified archive document');
  const substituted = buildZip('Substituted archive document');
  const verifyArchive = createAssistantPluginArchiveVerifier({
    zipSha256: createHash('sha256').update(approved).digest('hex'),
  });
  const observedScopes = [];
  let c1Attempts = 0;
  const consent = createAssistantExchange();
  const exchange = {
    open: (parent, getScope) => {
      c1Attempts += 1;
      observedScopes.push(getScope());
      return consent.open(parent, getScope);
    },
    revoke: () => consent.revoke(),
  };
  const ports = {
    profile,
    readArchive: () => readFile(archivePath),
    verifyArchive,
    exchange,
  };
  const request = (parent, argument = '') =>
    parent.webContents.executeJavaScript(`requestAssistantPlugin(${argument})`);

  const disabled = await createParent();
  const installPackagedEntry = createPackagedAssistantPluginEntry();
  installPackagedEntry(disabled);
  installPackagedEntry(disabled);
  assert.equal(await request(disabled), false);
  assert.equal(visibleTrustedChildren(disabled).length, 0);
  await assertManual(disabled);
  disabled.destroy();

  const unpinned = await createParent();
  await writeFile(archivePath, approved);
  installAssistantPluginEntry(unpinned, {
    ...ports,
    verifyArchive: verifyAssistantPluginArchive,
  });
  assert.equal(await request(unpinned), false);
  assert.equal(visibleTrustedChildren(unpinned).length, 0);
  assert.equal(c1Attempts, 0);
  unpinned.destroy();

  const parent = await createParent();
  installAssistantPluginEntry(parent, ports);
  assert.equal(
    await parent.webContents.executeJavaScript('typeof assistantPlugin'),
    'undefined',
  );
  assert.equal(await parent.webContents.executeJavaScript('probeConsent()'), false);
  assert.equal(c1Attempts, 0);
  await writeFile(archivePath, substituted);
  assert.equal(await request(parent, JSON.stringify(Array.from(approved))), false);
  assert.equal(parent.getChildWindows().length, 0);
  assert.equal(c1Attempts, 0);
  assert.equal(scopeChanges.size, 0);

  await writeFile(archivePath, approved);
  assert.equal(await request(parent, '{ profileId: "renderer", generation: 999 }'), true);
  const [trusted] = visibleTrustedChildren(parent);
  const contents = trusted.webContents;
  assert.notEqual(contents, parent.webContents);
  assert.notEqual(contents.mainFrame, parent.webContents.mainFrame);
  assert.notEqual(contents.session, parent.webContents.session);
  assert.equal(contents.mainFrame.url, contents.getURL());
  const preferences = contents.getLastWebPreferences();
  assert.equal(preferences.sandbox, true);
  assert.equal(preferences.contextIsolation, true);
  assert.equal(preferences.nodeIntegration, false);
  assert.equal(preferences.nodeIntegrationInSubFrames, false);
  assert.deepEqual(
    await contents.executeJavaScript(
      '[document.title, document.body.dataset.loaded, typeof require, typeof ea]',
    ),
    ['Verified archive document', 'archive script', 'undefined', 'undefined'],
  );
  assert.equal(await request(parent), true);
  assert.deepEqual(visibleTrustedChildren(parent), [trusted]);
  assert.equal(c1Attempts, 0);
  assert.equal(
    await contents.executeJavaScript('document.querySelector("button").onclick()'),
    true,
  );
  assert.deepEqual(observedScopes, [initialScope]);
  assert.equal(visibleTrustedChildren(parent).length, 2);
  const c1 = visibleTrustedChildren(parent).find((child) => child !== trusted);
  assert.ok(c1);
  assert.notEqual(c1.webContents, contents);
  assert.notEqual(c1.webContents.session, contents.session);
  assert.equal(
    (await c1.webContents.executeJavaScript('assistantExchange.availability()')).status,
    'unavailable',
  );
  changeScope({ ...initialScope, generation: 2 });
  changeScope(initialScope);
  assert.equal(trusted.isDestroyed(), true);
  assert.equal(c1.isDestroyed(), true);
  assert.equal(scopeChanges.size, 0);

  c1Attempts = 0;
  assert.equal(await request(parent), true);
  const [revoked] = visibleTrustedChildren(parent);
  changeScope(undefined);
  await assert.rejects(async () =>
    revoked.webContents.executeJavaScript('assistantPlugin.openConsent()'),
  );
  assert.equal(await request(parent), false);
  assert.equal(c1Attempts, 0);
  changeScope(initialScope);
  assert.equal(await request(parent), true);
  const [reloaded] = visibleTrustedChildren(parent);
  const unloaded = new Promise((resolve) => reloaded.once('closed', resolve));
  // Even a new load of the exact old URL must revoke its former document session.
  reloaded.webContents.reload();
  await unloaded;
  assert.equal(c1Attempts, 0);
  assert.equal(scopeChanges.size, 0);
  await assertManual(parent);
  parent.destroy();
  console.log(
    JSON.stringify({
      electron: process.versions.electron,
      isolatedVerifiedArchive: true,
      trustedC1Opened: 1,
      noPinOpened: 0,
      sharedRendererC1Opened: 0,
      substitutedArchiveOpened: 0,
      revokedSessionOpened: 0,
      reloadedSessionOpened: 0,
      manualEntry: true,
    }),
  );
};

const timeLimit = setTimeout(() => {
  console.error('Assistant loader probe timed out');
  app.exit(1);
}, 20_000);
app
  .whenReady()
  .then(run)
  .then(
    () => {
      clearTimeout(timeLimit);
      app.exit(0);
    },
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
