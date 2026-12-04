const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { strToU8, strFromU8, zipSync } = require('fflate');

require('ts-node').register({ transpileOnly: true, preferTsExts: true });

const {
  createAssistantPluginArchiveVerifier,
} = require('./assistant-exchange/plugin-archive.ts');
const { readAssistantPluginAssets } = require('./assistant-exchange/plugin-assets.ts');

test('reads the assistant page and resources from the exact verified ZIP snapshot', () => {
  const html = '<title>Assistant</title><script src="/assistant/assets/ui.js"></script>';
  const script = 'document.title = "Ready";';
  const zip = zipSync({
    'assistant.html': strToU8(html),
    'assistant/assets/ui.js': strToU8(script),
    'assistant/ui.css': strToU8('button { color: red }'),
    'index.html': strToU8('<title>Manual Telos</title>'),
    'plugin.js': strToU8('console.log("background");'),
    'assistant/foreign.html': strToU8('<title>Foreign document</title>'),
    'assistant/../outside.js': strToU8('console.log("outside");'),
  });
  const verify = createAssistantPluginArchiveVerifier({
    zipSha256: createHash('sha256').update(zip).digest('hex'),
  });

  const snapshot = verify(zip);
  assert.ok(snapshot);
  zip.fill(0);
  assert.equal(verify(zip), undefined);
  const assets = readAssistantPluginAssets(snapshot);
  assert.deepEqual(
    [...assets.keys()],
    ['assistant.html', 'assistant/assets/ui.js', 'assistant/ui.css'],
  );
  assert.equal(strFromU8(assets.get('assistant.html').bytes), html);
  assert.equal(strFromU8(assets.get('assistant/assets/ui.js').bytes), script);
  assert.equal(assets.get('assistant/ui.css').contentType, 'text/css; charset=utf-8');
});

test('refuses a ZIP without the dedicated page even if the manual entry exists', () => {
  const zip = zipSync({ 'index.html': strToU8('<title>Manual Telos</title>') });
  assert.throws(() => readAssistantPluginAssets(zip), /Missing assistant archive entry/);
});

test('refuses an assistant asset set exceeding the inflated byte budget', () => {
  const zip = zipSync({
    'assistant.html': strToU8('<title>Assistant</title>'),
    'assistant/ui.js': new Uint8Array(16 * 1024 * 1024),
  });
  assert.throws(() => readAssistantPluginAssets(zip), /Invalid assistant archive assets/);
});
