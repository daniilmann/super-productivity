const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { readdirSync } = require('node:fs');
const { mkdtemp, readdir, rm, stat, unlink, writeFile } = require('node:fs/promises');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { strToU8, zipSync } = require('fflate');

require('ts-node').register({ transpileOnly: true, preferTsExts: true });

const entries = {
  'manifest.json': strToU8(JSON.stringify({ id: 'synthetic-plugin', iFrame: true })),
  'index.html': strToU8('<!doctype html><title>Synthetic plugin</title>'),
};
const zip = Buffer.from(zipSync(entries));
const repacked = Buffer.from(zipSync(entries, { comment: 'different archive bytes' }));
const pin = { zipSha256: createHash('sha256').update(zip).digest('hex') };

// Keep the verifier and file store real. Supply a test pin and the native dialog boundary.
const dialog = {
  showOpenDialog() {
    assert.fail('unexpected native picker');
  },
};
const originalLoad = Module._load;
Module._load = function (request, parent, ...args) {
  if (
    request === './plugin-archive-pin.json' &&
    parent?.filename === require.resolve('./assistant-exchange/plugin-archive.ts')
  ) {
    return pin;
  }
  if (
    request === 'electron' &&
    parent?.filename === require.resolve('./assistant-exchange/kr-profile-setup.ts')
  ) {
    return { dialog };
  }
  return originalLoad.call(this, request, parent, ...args);
};
const {
  createAssistantPluginArchiveStore,
  OFFER_ASSISTANT_ARCHIVE,
  verifyAssistantPluginArchive,
  installAssistantArchiveOffer,
  createKrProfileSetup,
} = (() => {
  try {
    return {
      ...require('./assistant-exchange/plugin-archive-store.ts'),
      ...require('./assistant-exchange/plugin-archive.ts'),
      ...require('./assistant-exchange/plugin-archive-ipc.ts'),
      ...require('./assistant-exchange/kr-profile-setup.ts'),
    };
  } finally {
    Module._load = originalLoad;
  }
})();
const { createKrOwnerProfile } = require('./assistant-exchange/kr-profile.ts');

const archiveName = 'assistant-plugin-archive.zip';
const createFixture = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'assistant-archive-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'selected.zip');
  await writeFile(source, zip);
  return {
    root,
    source,
    target: join(root, archiveName),
    archive: createAssistantPluginArchiveStore(root),
  };
};
const current = () => true;

test('cancels a staged archive import before publication and cleans up the staged file', async (t) => {
  const { archive, source, root } = await createFixture(t);
  let sawStagedFile = false;
  const stillChoosing = () => {
    sawStagedFile ||= readdirSync(root).some((name) => name.endsWith('.tmp'));
    return !sawStagedFile;
  };

  assert.equal(await archive.importFile(source, stillChoosing), false);
  assert.equal(sawStagedFile, true);
  assert.equal(await archive.read(), undefined);
  assert.deepEqual(await readdir(root), ['selected.zip']);
});

test('keeps one exact archive after two identical products and a failed replacement', async (t) => {
  const { archive, source, target, root } = await createFixture(t);
  assert.deepEqual(
    await Promise.all([archive.offer(zip, current), archive.importFile(source, current)]),
    [true, true],
  );
  assert.deepEqual(await archive.read(), zip);
  const { ino, mode } = await stat(target);
  assert.equal(mode & 0o777, 0o600);
  assert.equal(await archive.offer(zip, current), true);
  await writeFile(source, repacked);
  assert.equal(await archive.importFile(source, current), false);
  assert.equal((await stat(target)).ino, ino);
  assert.deepEqual(await archive.read(), zip);
  assert.deepEqual((await readdir(root)).sort(), [archiveName, 'selected.zip']);

  const reopened = createAssistantPluginArchiveStore(root);
  assert.deepEqual(verifyAssistantPluginArchive(await reopened.read()), zip);
  await writeFile(target, repacked);
  assert.deepEqual(await reopened.read(), repacked);
  assert.equal(verifyAssistantPluginArchive(await reopened.read()), undefined);
  await unlink(target);
  assert.equal(await reopened.read(), undefined);
});

test('publishes the ZIP only for the current desktop document and returns void across IPC', async (t) => {
  const { archive } = await createFixture(t);
  const contents = new EventEmitter();
  const stockPage = 'file:///fixture/app.asar/index.html';
  const frame = { url: stockPage + '#/tag/TODAY', detached: false };
  const handlers = new Map();
  Object.assign(contents, {
    mainFrame: frame,
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    ipc: { handle: (name, handler) => handlers.set(name, handler) },
  });
  installAssistantArchiveOffer(contents, stockPage, archive);
  const offer = (candidate, senderFrame = frame) =>
    handlers.get(OFFER_ASSISTANT_ARCHIVE)({ sender: contents, senderFrame }, candidate);

  assert.equal(await offer(zip, { ...frame }), undefined);
  assert.equal(await archive.read(), undefined);
  const staleOffer = offer(zip);
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  assert.equal(await staleOffer, undefined);
  assert.equal(await archive.read(), undefined);
  assert.equal(await offer(repacked), undefined);
  assert.equal(await archive.read(), undefined);
  assert.equal(await offer(zip), undefined);
  assert.deepEqual(await archive.read(), zip);
});

test('first pairing requires the exact ZIP before offering to choose the public registry', async (t) => {
  const { archive, root, source } = await createFixture(t);
  const wrongZip = join(root, 'repacked.zip');
  await writeFile(wrongZip, repacked);
  const cancel = { canceled: true, filePaths: [] };
  const choices = [
    cancel,
    { canceled: false, filePaths: [wrongZip] },
    { canceled: false, filePaths: [source] },
    cancel,
  ];
  const pickers = [];
  t.mock.method(dialog, 'showOpenDialog', async (_window, options) => {
    pickers.push(options.filters[0].extensions[0]);
    return choices.shift();
  });
  const owner = createKrOwnerProfile({ read: () => undefined, save: async () => false });
  owner.refresh();
  const checkStock = t.mock.fn(async () => true);
  const setup = createKrProfileSetup(owner, checkStock, archive);
  const window = { close: t.mock.fn() };
  const { signal } = new AbortController();

  assert.equal(await setup.choose(window, signal), false);
  assert.equal(await archive.read(), undefined);
  assert.equal(await setup.choose(window, signal), false);
  assert.equal(await archive.read(), undefined);
  assert.equal(await setup.choose(window, signal), false);
  assert.deepEqual(verifyAssistantPluginArchive(await archive.read()), zip);
  assert.deepEqual(pickers, ['zip', 'zip', 'zip', 'json']);
  assert.equal(setup.hasAdmission(), false);
  assert.equal(checkStock.mock.callCount(), 0);
  assert.equal(window.close.mock.callCount(), 0);
});
