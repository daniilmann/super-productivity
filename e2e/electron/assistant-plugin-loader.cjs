// After npm run electron:build, launch this file with the local Electron executable.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtempSync } = require('node:fs');
const { readFile, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { app, BrowserWindow, session, webContents } = require('electron');
const { buildSync } = require('esbuild');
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
app.setPath('crashDumps', profilePath);
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('proxy-server', 'http://127.0.0.1:9');
app.commandLine.appendSwitch('proxy-bypass-list', '<-loopback>');
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
registerAssistantPluginScheme();
app.on('window-all-closed', () => undefined);
const verifiedTrace = [];
app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() !== 'browserView') return;
  contents.on('did-start-navigation', ({ url }) => {
    verifiedTrace.push(['navigation', new URL(url).protocol]);
  });
  contents.on('did-fail-load', (_event, code, description) => {
    verifiedTrace.push(['load-failed', code, description]);
  });
  contents.on('did-finish-load', () => verifiedTrace.push(['loaded']));
  contents.on('preload-error', (_event, _path, error) => {
    verifiedTrace.push(['preload-error', error.message]);
  });
  contents.on('ipc-message', (_event, channel) => {
    verifiedTrace.push(['ipc', channel]);
  });
});

const buildZip = (title) =>
  zipSync({
    'manifest.json': strToU8('{"id":"sp-telos"}'),
    'index.html': strToU8('<title>Manual Telos</title>'),
    'assistant.html': strToU8(
      `<!doctype html><title>${title}</title><body><script src="/assistant/ui.js"></script></body>`,
    ),
    'assistant/ui.js': strToU8(`document.body.dataset.loaded = 'archive script';`),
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

const getVerifiedContents = () =>
  webContents
    .getAllWebContents()
    .find((contents) => contents.getURL().startsWith('planner-assistant://'));

const makeParentMarkup = () => {
  const { outputFiles } = buildSync({
    stdin: {
      resolveDir: __dirname,
      loader: 'js',
      contents: `
        import { buildPluginIframeHtml, handlePluginMessage, PLUGIN_IFRAME_SANDBOX } from '../../src/app/plugins/util/plugin-iframe.util';
        const config = {
          pluginId: 'sp-telos',
          manifest: {},
          baseCfg: {},
          bridgeToken: 'smoke-bridge',
          bridgeGeneration: 1,
          boundMethods: {},
          indexHtml: \`<button id="open">Assistant</button><button id="kr">Assistant for KR</button>
            <script>
              const open = (krRef) => {
                window.result = window.PluginAPI.openAssistant?.(krRef) ?? Promise.resolve(false);
              };
              document.querySelector('#open').onclick = () => open();
              document.querySelector('#kr').onclick = () => open('selected-kr');
            </script>\`,
        };
        const iframe = document.querySelector('iframe');
        iframe.setAttribute('sandbox', PLUGIN_IFRAME_SANDBOX);
        window.addEventListener('message', (event) => {
          if (event.source !== iframe.contentWindow) return;
          const doc = iframe.contentDocument;
          const isCurrent = () =>
            iframe.contentDocument === doc &&
            doc.documentElement.getAttribute('data-sp-save-document') === event.data.documentBinding;
          void handlePluginMessage(event, config, isCurrent);
        });
        iframe.srcdoc = buildPluginIframeHtml(config);
      `,
    },
    bundle: true,
    write: false,
  });
  return `<!doctype html><button id="manual" onclick="this.textContent='Manual OK'">Manual</button>
    <iframe></iframe><script>${outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
};

const createProbeSession = async () => {
  const parentSession = session.fromPartition('assistant-loader-test-parent');
  const probePreload = join(profilePath, 'probe-preload.cjs');
  await writeFile(
    probePreload,
    `const { contextBridge, ipcRenderer } = require('electron');
     contextBridge.exposeInMainWorld('probeConsent', () =>
       ipcRenderer.invoke('assistant-plugin:open-consent').catch(() => false));
     contextBridge.exposeInMainWorld('probeC1', () =>
       ipcRenderer.invoke('assistant-exchange:c1', 'availability').catch(() => false));`,
  );
  parentSession.registerPreloadScript({ type: 'frame', filePath: probePreload });
};

const createParent = async (hasCapability = true) => {
  const parentSession = session.fromPartition('assistant-loader-test-parent');
  const parent = new BrowserWindow({
    show: false,
    webPreferences: {
      session: parentSession,
      preload: hasCapability ? join(__dirname, '../../electron/preload.js') : undefined,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
    },
  });
  parent.webContents.ipc.handle('JIRA_REGISTER_CAPABILITY', () => null);
  const parentPath = join(profilePath, 'parent.html');
  await writeFile(parentPath, makeParentMarkup());
  await parent.loadFile(parentPath);
  return parent;
};

const assertManual = async (parent) => {
  assert.equal(
    await parent.webContents.executeJavaScript(`
      document.querySelector('#manual').click();
      document.querySelector('#manual').textContent;
    `),
    'Manual OK',
  );
};

let phase = 'start';
const run = async () => {
  assert.equal(app.commandLine.hasSwitch('no-sandbox'), false);
  await createProbeSession();
  const archivePath = join(profilePath, 'host-owned.zip');
  const approved = buildZip('Verified archive document');
  const substituted = buildZip('Substituted archive document');
  const verifyArchive = createAssistantPluginArchiveVerifier({
    zipSha256: createHash('sha256').update(approved).digest('hex'),
  });
  const observedEntries = [];
  let c1Attempts = 0;
  const consent = createAssistantExchange();
  const exchange = {
    open: (parent, getScope, context, lifetime) => {
      c1Attempts += 1;
      observedEntries.push({ scope: getScope(), krRef: context.krRef });
      return consent.open(parent, getScope, context, lifetime);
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
  const clickEntry = (parent, button) =>
    parent.webContents.executeJavaScript(`
      (async () => {
        const iframe = document.querySelector('iframe');
        if (!iframe.contentDocument.querySelector('#open')) {
          await new Promise((resolve) => iframe.addEventListener('load', resolve, { once: true }));
        }
        iframe.contentDocument.querySelector(${JSON.stringify(button)}).click();
        return iframe.contentWindow.result;
      })()
    `);

  phase = 'packaged entry without profile';
  const disabled = await createParent();
  const installPackagedEntry = createPackagedAssistantPluginEntry();
  installPackagedEntry(disabled);
  installPackagedEntry(disabled);
  assert.equal(await clickEntry(disabled, '#open'), false);
  assert.equal(visibleTrustedChildren(disabled).length, 0);
  await assertManual(disabled);
  disabled.destroy();

  phase = 'manual path without capability';
  const desktopWithoutCapability = await createParent(false);
  assert.equal(await clickEntry(desktopWithoutCapability, '#kr'), false);
  await assertManual(desktopWithoutCapability);
  desktopWithoutCapability.destroy();

  phase = 'archive without pin';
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

  phase = 'foreign frame and substituted archive';
  const parent = await createParent();
  installAssistantPluginEntry(parent, ports);
  parent.show();
  assert.equal(parent.isVisible(), true);
  assert.equal(
    await parent.webContents.executeJavaScript('typeof assistantPlugin'),
    'undefined',
  );
  assert.equal(await parent.webContents.executeJavaScript('probeConsent()'), false);
  assert.equal(await parent.webContents.executeJavaScript('probeC1()'), false);
  assert.equal(c1Attempts, 0);
  await writeFile(archivePath, substituted);
  assert.equal(await clickEntry(parent, '#open'), false);
  assert.equal(await request(parent, JSON.stringify(Array.from(approved))), false);
  assert.equal(parent.getChildWindows().length, 0);
  assert.equal(c1Attempts, 0);
  assert.equal(scopeChanges.size, 0);

  phase = 'selected KR opens exactly one C1';
  await writeFile(archivePath, approved);
  assert.equal(
    await request(parent, '{ profileId: "renderer", generation: 999 }'),
    false,
  );
  assert.equal(await clickEntry(parent, '#kr'), true);
  phase = 'inspect the verified document behind C1';
  const [c1] = visibleTrustedChildren(parent);
  assert.ok(c1);
  assert.deepEqual(parent.getChildWindows(), [c1]);
  assert.equal(BrowserWindow.getAllWindows().length, 2);
  assert.equal(
    parent.contentView.children.filter((view) => !view.getVisible()).length,
    1,
  );
  const contents = getVerifiedContents();
  assert.ok(contents);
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
    await contents.mainFrame.executeJavaScript(
      '[document.title, document.body.dataset.loaded, typeof require, typeof ea, typeof assistantPlugin, typeof assistantExchange]',
    ),
    [
      'Verified archive document',
      'archive script',
      'undefined',
      'undefined',
      'undefined',
      'undefined',
    ],
  );
  phase = 'repeat the navigation while C1 is open';
  assert.equal(await clickEntry(parent, '#kr'), true);
  assert.deepEqual(visibleTrustedChildren(parent), [c1]);
  assert.equal(c1Attempts, 1);
  assert.deepEqual(observedEntries, [{ scope: initialScope, krRef: 'selected-kr' }]);
  assert.notEqual(c1.webContents, contents);
  assert.notEqual(c1.webContents.session, contents.session);
  phase = 'read C1 availability';
  assert.deepEqual(
    await c1.webContents.executeJavaScript('assistantExchange.availability()'),
    {
      status: 'unavailable',
      reason: 'adapter-unavailable',
      manualAvailable: true,
      canSetCredential: false,
    },
  );
  phase = 'scope change closes both documents';
  const retired = new Promise((resolve) => contents.once('destroyed', resolve));
  changeScope({ ...initialScope, generation: 2 });
  changeScope(initialScope);
  await retired;
  assert.equal(c1.isDestroyed(), true);
  assert.equal(scopeChanges.size, 0);

  phase = 'manual path after revocation';
  c1Attempts = 0;
  assert.equal(await clickEntry(parent, '#open'), true);
  assert.deepEqual(observedEntries.at(-1), { scope: initialScope, krRef: undefined });
  const revoked = getVerifiedContents();
  assert.ok(revoked);
  const destroyed = new Promise((resolve) => revoked.once('destroyed', resolve));
  changeScope(undefined);
  await destroyed;
  assert.equal(revoked.isDestroyed(), true);
  assert.equal(await clickEntry(parent, '#kr'), false);
  assert.equal(c1Attempts, 1);
  phase = 'reload revokes the verified document';
  changeScope(initialScope);
  assert.equal(await clickEntry(parent, '#open'), true);
  const reloading = getVerifiedContents();
  assert.ok(reloading);
  const [reloaded] = visibleTrustedChildren(parent);
  const unloaded = new Promise((resolve) => reloaded.once('closed', resolve));
  // Even a new load of the exact old URL must revoke its former document session.
  reloading.reload();
  await unloaded;
  assert.equal(c1Attempts, 2);
  assert.equal(scopeChanges.size, 0);

  phase = 'close and reopen from another entry';
  assert.equal(await clickEntry(parent, '#open'), true);
  const [manuallyClosed] = visibleTrustedChildren(parent);
  const manualClose = new Promise((resolve) => manuallyClosed.once('closed', resolve));
  manuallyClosed.close();
  await manualClose;
  assert.equal(await clickEntry(parent, '#kr'), true);
  assert.equal(visibleTrustedChildren(parent).length, 1);
  assert.deepEqual(observedEntries.at(-1), { scope: initialScope, krRef: 'selected-kr' });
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
  console.error(`Assistant loader probe timed out during ${phase}`, verifiedTrace);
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
      console.error(
        `Assistant loader probe failed during ${phase}`,
        error,
        verifiedTrace,
      );
      app.exit(1);
    },
  );
