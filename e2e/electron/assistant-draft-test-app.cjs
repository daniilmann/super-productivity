const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const { basename, isAbsolute, join } = require('node:path');
const { app, BrowserWindow, session } = require('electron');
const { buildSync } = require('esbuild');
const { strFromU8, unzipSync } = require('fflate');
const { createAssistantExchange } = require('../../electron/assistant-exchange/host');
const {
  createAssistantPluginArchiveVerifier,
} = require('../../electron/assistant-exchange/plugin-archive');
const {
  installAssistantPluginEntry,
  registerAssistantPluginScheme,
} = require('../../electron/assistant-exchange/plugin-loader');
const { createTestPorts } = require('./assistant-exchange-test-ports.cjs');

const runRoot = process.env.TMPDIR;
assert.ok(runRoot && isAbsolute(runRoot));
assert.match(basename(runRoot), /^sp-assistant-draft-/);
const profilePath = join(runRoot, 'profile');
assert.equal(app.commandLine.getSwitchValue('user-data-dir'), profilePath);
assert.equal(app.commandLine.hasSwitch('no-sandbox'), false);
assert.equal(process.versions.electron, '44.10.0');
for (const name of ['userData', 'sessionData', 'logs', 'crashDumps']) {
  app.setPath(name, profilePath);
}
registerAssistantPluginScheme();
app.on('window-all-closed', () => undefined);

const zipSha256 = process.env.SP_ASSISTANT_DRAFT_E2E_ZIP_SHA256;
assert.match(zipSha256 ?? '', /^[a-f0-9]{64}$/);
const verifyArchive = createAssistantPluginArchiveVerifier({ zipSha256 });
const zip = verifyArchive(readFileSync(process.env.SP_ASSISTANT_DRAFT_E2E_ZIP));
assert.ok(zip, 'The fixture requires the independently pinned Telos ZIP');
const indexHtml = strFromU8(unzipSync(zip)['index.html']);
const krRef = 'kr:10000000-0000-4000-8000-000000000001';
const goalRef = 'objective:10000000-0000-4000-8000-000000000003';
const krTitle = 'Измерение для прогона B2';
const kr = {
  v: 2,
  at: 1795860000000,
  ver: '10000000-0000-4000-8000-000000000002',
  kind: 'kr',
  statement: krTitle,
  baseline: '1',
  target: '4',
  dataSource: 'Тест',
  objectiveKey: goalRef,
  status: 'active',
  history: [],
};

const scopes = {
  original: { profileId: 'native-draft', generation: 1 },
  otherProfile: { profileId: 'native-draft-other', generation: 1 },
  nextGeneration: { profileId: 'native-draft', generation: 2 },
};
let scope = scopes.original;
const listeners = new Set();
const profile = {
  getActiveScope: () => scope,
  onScopeChanged: (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

const transcript = join(runRoot, 'transport.jsonl');
const ports = createTestPorts(transcript);
const exchange = createAssistantExchange({
  ...ports,
  post: async (...args) => {
    await ports.post(...args);
    throw new Error('The draft scenario must not reach the synthetic transport');
  },
  readSource: async (current, ref) => {
    if (
      current.profileId !== scope.profileId ||
      current.generation !== scope.generation
    ) {
      return undefined;
    }
    if (ref === krRef)
      return { kind: 'key-result', text: krTitle, parentRefs: [goalRef] };
    if (ref === goalRef) return { kind: 'goal', text: 'Тестовая цель', parentRefs: [] };
    return undefined;
  },
  registerOffered: async () => {
    throw new Error('The draft scenario must not register an offer');
  },
});

const parentMarkup = () => {
  const { outputFiles } = buildSync({
    stdin: {
      resolveDir: __dirname,
      contents: `
        import { buildPluginIframeHtml, handlePluginMessage, PLUGIN_IFRAME_SANDBOX } from '../../src/app/plugins/util/plugin-iframe.util';
        const ref = ${JSON.stringify(krRef)};
        const record = ${JSON.stringify(JSON.stringify(kr))};
        const config = {
          pluginId: 'sp-telos', manifest: {}, baseCfg: {},
          bridgeToken: 'telos-draft-fixture', bridgeGeneration: 1,
          pluginBridge: { registerHook: () => undefined },
          boundMethods: {
            listSyncedDataKeys: (prefix) => ref.startsWith(prefix) ? [ref] : [],
            loadPersistedData: (key) => key === ref ? record : null,
            getAppState: () => ({ projects: {}, tags: {} }),
            getTasks: () => [], getArchivedTasks: () => [],
          },
          indexHtml: ${JSON.stringify(indexHtml)},
        };
        const iframe = document.querySelector('iframe');
        iframe.setAttribute('sandbox', PLUGIN_IFRAME_SANDBOX);
        window.addEventListener('message', (event) => {
          if (event.source !== iframe.contentWindow) return;
          const doc = iframe.contentDocument;
          if (event.data?.type === 'PLUGIN_MESSAGE' && event.data.message.cmd === 'compatibility') {
            event.source.postMessage({
              type: 'PLUGIN_MESSAGE_RESPONSE', messageId: event.data.messageId, result: null,
            }, '*');
            return;
          }
          void handlePluginMessage(event, config, () => iframe.contentDocument === doc &&
            doc.documentElement.getAttribute('data-sp-save-document') === event.data.documentBinding);
        });
        iframe.srcdoc = buildPluginIframeHtml(config);
      `,
    },
    bundle: true,
    write: false,
  });
  return `<!doctype html><meta charset="utf-8"><iframe width="800" height="650"></iframe>
    <script>${outputFiles[0].text.replaceAll('</script', '<\\/script')}</script>`;
};

// Executed read-only in the verified document. Abort upgrades so this probe
// cannot create a database or seed the row it is supposed to observe.
const readStoredDraft = async (key) => {
  const name = 'sp-telos-drafts';
  if (!(await indexedDB.databases()).some((database) => database.name === name)) {
    return null;
  }
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(name);
    opening.onerror = () => reject(opening.error);
    opening.onupgradeneeded = () => opening.transaction.abort();
    opening.onsuccess = () => {
      const database = opening.result;
      const transaction = database.transaction('drafts', 'readonly');
      const request = transaction.objectStore('drafts').get(key);
      transaction.onabort = () => {
        database.close();
        reject(transaction.error);
      };
      transaction.oncomplete = () => {
        database.close();
        resolve(request.result ?? null);
      };
    };
  });
};

const draftKey = `assistant-draft:${scopes.original.profileId}`;

const abortNextDraftRead = (key) => {
  const get = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function (query) {
    const request = get.call(this, query);
    if (
      query === key &&
      this.transaction.mode === 'readonly' &&
      this.transaction.db.name === 'sp-telos-drafts' &&
      this.name === 'drafts'
    ) {
      IDBObjectStore.prototype.get = get;
      this.transaction.abort();
    }
    return request;
  };
};

const verifiedContents = (parent) => {
  const hidden = parent.contentView.children.filter(
    (view) =>
      !view.getVisible() && view.webContents?.getURL().startsWith('planner-assistant://'),
  );
  assert.equal(hidden.length, 1, 'Expected one verified hidden document');
  return hidden[0].webContents;
};

let failRead = false;
let heldSave;

// Observe completion of the real Main cancel handler before releasing the save.
app.on('web-contents-created', (_event, contents) => {
  const handle = contents.ipc.handle.bind(contents.ipc);
  contents.ipc.handle = (channel, handler) => {
    if (channel !== 'assistant-exchange:c1') {
      handle(channel, handler);
      return;
    }
    handle(channel, async (event, command, ...args) => {
      const result = await handler(event, command, ...args);
      if (command === 'cancel' && heldSave?.input) heldSave.cancelled = true;
      return result;
    });
  };
});

const start = async () => {
  const html = join(runRoot, 'parent.html');
  writeFileSync(html, parentMarkup());
  const parentSession = session.fromPartition('assistant-draft-test-parent');
  parentSession.webRequest.onBeforeRequest(({ url }, respond) => {
    respond({ cancel: /^(https?|wss?):/.test(url) });
  });
  const parent = new BrowserWindow({
    show: false,
    width: 900,
    height: 760,
    webPreferences: {
      session: parentSession,
      preload: join(__dirname, '../../electron/preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  parent.webContents.ipc.handle('JIRA_REGISTER_CAPABILITY', () => null);
  let opened;
  installAssistantPluginEntry(parent, {
    profile,
    readArchive: async () => zip,
    verifyArchive,
    exchange: {
      open: async (owner, getScope, context, lifetime) => {
        opened = { scope: getScope(), krRef: context.krRef };
        if (failRead) {
          failRead = false;
          await verifiedContents(parent).mainFrame.executeJavaScript(
            `(${abortNextDraftRead})(${JSON.stringify(draftKey)})`,
          );
        }
        const store = context.verifiedDocument.drafts;
        if (store) {
          context.verifiedDocument.drafts = {
            read: store.read,
            save: (input) => {
              if (!heldSave || heldSave.input) return store.save(input);
              heldSave.input = input;
              return heldSave.promise;
            },
          };
        }
        return exchange.open(owner, getScope, context, lifetime);
      },
      revoke: exchange.revoke,
    },
  });
  globalThis.assistantDraftTest = {
    inspect: async () => {
      const children = parent.getChildWindows();
      const contents = verifiedContents(parent);
      const { protocol, host } = new URL(contents.getURL());
      return {
        opened,
        visibleChildren: children.filter((child) => child.isVisible()).length,
        children: children.length,
        origin: `${protocol}//${host}`,
        storagePath: contents.session.getStoragePath(),
        row: await contents.mainFrame.executeJavaScript(
          `(${readStoredDraft})(${JSON.stringify(draftKey)})`,
        ),
      };
    },
    selectScope: (name) => {
      assert.ok(Object.hasOwn(scopes, name));
      scope = scopes[name];
      for (const listener of listeners) listener();
    },
    failNextRead: () => {
      failRead = true;
    },
    holdNextSave: () => {
      assert.equal(heldSave, undefined);
      heldSave = { ...Promise.withResolvers(), cancelled: false };
    },
    pendingSave: () =>
      heldSave?.input && { input: heldSave.input, cancelled: heldSave.cancelled },
    failPendingSave: () => {
      assert.ok(heldSave?.input && heldSave.cancelled);
      heldSave.resolve(false);
      heldSave = undefined;
    },
  };
  await parent.loadFile(html);
  parent.show();
};

const startupLimit = setTimeout(() => {
  console.error('Telos draft fixture timed out before the parent window was ready');
  app.exit(124);
}, 12_000);
app
  .whenReady()
  .then(start)
  .then(
    () => clearTimeout(startupLimit),
    (error) => {
      clearTimeout(startupLimit);
      console.error(error);
      app.exit(1);
    },
  );
