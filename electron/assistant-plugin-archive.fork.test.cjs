const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { strToU8, zipSync } = require('fflate');

require('ts-node').register({ transpileOnly: true, preferTsExts: true });

const {
  createAssistantPluginArchiveVerifier,
  verifyAssistantPluginArchive,
} = require('./assistant-exchange/plugin-archive.ts');

const indexHtml = '<!doctype html><title>Synthetic plugin</title><p>Draft 🌱</p>';
const manifest = { id: 'synthetic-plugin', iFrame: true };
const makeZip = (html, comment = '') =>
  zipSync(
    { 'manifest.json': strToU8(JSON.stringify(manifest)), 'index.html': strToU8(html) },
    { comment },
  );
const pinFor = (zip) => ({ zipSha256: createHash('sha256').update(zip).digest('hex') });

test('returns an owned snapshot of the ZIP pinned by trusted main composition', () => {
  const zip = makeZip(indexHtml);
  const expected = Buffer.from(zip);
  const verify = createAssistantPluginArchiveVerifier(pinFor(zip));

  const verified = verify(zip);
  zip.fill(0);
  assert.deepEqual(verified, expected);
});

test('whole ZIP verification rejects a different document and repacked identical entries', () => {
  const zip = makeZip(indexHtml);
  const verify = createAssistantPluginArchiveVerifier(pinFor(zip));

  assert.equal(verify(makeZip('<p>Different document</p>')), undefined);
  assert.equal(verify(makeZip(indexHtml, 'Different archive bytes')), undefined);
  assert.equal(verify({ manifest, indexHtml, ...pinFor(zip) }), undefined);
});

test('missing or malformed packaged pins fail closed', () => {
  const zip = makeZip(indexHtml);

  assert.equal(verifyAssistantPluginArchive(zip), undefined);
  assert.equal(createAssistantPluginArchiveVerifier({})(zip), undefined);
  assert.equal(
    createAssistantPluginArchiveVerifier({ zipSha256: 'invalid' })(zip),
    undefined,
  );
});

test('rejects empty and oversized inputs even with a matching digest', () => {
  for (const bytes of [new Uint8Array(), new Uint8Array(10 * 1024 * 1024 + 1)]) {
    assert.equal(createAssistantPluginArchiveVerifier(pinFor(bytes))(bytes), undefined);
  }
});
