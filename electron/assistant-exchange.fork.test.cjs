const test = require('node:test');
const assert = require('node:assert/strict');

require('ts-node').register({ transpileOnly: true, preferTsExts: true });

const {
  createAssistantConsentBroker,
} = require('./assistant-exchange/consent-broker.ts');

const RECIPIENT = Object.freeze({
  providerId: 'synthetic-provider',
  model: 'synthetic-model',
  url: 'https://assistant.invalid/turns',
  method: 'POST',
});
const CREDENTIAL = 'synthetic-credential';
const DRAFT = 'Цель 🌱\nCafe\u0301';
const SHOWN_BODY = '{\n  "input": "Цель 🌱\\nCafe\u0301"\n}\n';

// Main supplies the actual IPC sender frame and the live C1 registration, with
// a fresh documentSessionId for each document or session. The form supplies only
// a binding ID to send. The broker owns the preview and its consumption. The
// injected adapter serializes strings and posts UTF-8 bytes.
const setup = () => {
  const senderFrame = Object.freeze({});
  const state = {
    surface: {
      senderFrame,
      documentSessionId: 'document-a',
      profileId: 'profile-a',
      generation: 1,
    },
    recipient: RECIPIENT,
    readCredential: async () => CREDENTIAL,
  };
  const posts = [];
  const broker = createAssistantConsentBroker({
    getLiveSurface: () => state.surface,
    getRecipient: () => state.recipient,
    readCredential: () => state.readCredential(),
    serializeTurn: (text) => `${JSON.stringify({ input: text }, null, 2)}\n`,
    post: async ({ recipient, body }, credential) => {
      assert.ok(body instanceof Uint8Array);
      posts.push({ recipient, body: Buffer.from(body), credential });
    },
  });
  return { broker, senderFrame, state, posts };
};

const prepare = async (broker, senderFrame, text = DRAFT) => {
  const preview = await broker.createPreview(senderFrame, text);
  assert.equal(typeof preview.bindingId, 'string');
  assert.ok(preview.bindingId.length > 0);
  return preview;
};

test('EX-01 reports credential storage refusal and preserves manual access', async () => {
  const { broker, senderFrame, state, posts } = setup();
  const available = await broker.getAvailability();
  assert.equal(available.status, 'available');
  const { bindingId } = await prepare(broker, senderFrame);

  state.readCredential = async () => {
    throw new Error('synthetic credential storage refusal');
  };
  const unavailable = await broker.getAvailability();
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.reason, 'credential-unavailable');
  assert.equal(unavailable.manualAvailable, true);
  assert.equal((await broker.send(senderFrame, bindingId)).status, 'denied');
  assert.deepEqual(posts, []);
});

test('EX-02 posts exactly the shown UTF-8 bytes to the pinned recipient', async () => {
  const { broker, senderFrame, posts } = setup();
  const preview = await prepare(broker, senderFrame);
  assert.equal(preview.body, SHOWN_BODY);
  assert.deepEqual(preview.recipient, RECIPIENT);
  assert.deepEqual(posts, []);

  assert.equal((await broker.send(senderFrame, preview.bindingId)).status, 'sent');
  assert.deepEqual(posts, [
    {
      recipient: RECIPIENT,
      body: Buffer.from(preview.body, 'utf8'),
      credential: CREDENTIAL,
    },
  ]);
});

test('EX-02 uses only the current preview after editing the draft', async () => {
  const { broker, senderFrame, posts } = setup();
  const earlier = await prepare(broker, senderFrame);
  const current = await prepare(broker, senderFrame, 'Новая цель');
  assert.notEqual(current.bindingId, earlier.bindingId);
  assert.notEqual(current.body, earlier.body);

  assert.equal((await broker.send(senderFrame, earlier.bindingId)).status, 'denied');
  assert.deepEqual(posts, []);
  assert.equal((await broker.send(senderFrame, current.bindingId)).status, 'sent');
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, Buffer.from(current.body, 'utf8'));
});

test('EX-02 cancellation revokes the displayed binding before any post', async () => {
  const { broker, senderFrame, posts } = setup();
  const { bindingId } = await prepare(broker, senderFrame);
  await broker.revokePreview(bindingId);

  assert.equal((await broker.send(senderFrame, bindingId)).status, 'denied');
  assert.deepEqual(posts, []);
});

test('EX-02 denies the previous binding after the pinned address changes', async () => {
  const { broker, senderFrame, state, posts } = setup();
  const { bindingId } = await prepare(broker, senderFrame);
  state.recipient = { ...RECIPIENT, url: 'https://assistant.invalid/other-turns' };

  assert.equal((await broker.send(senderFrame, bindingId)).status, 'denied');
  assert.deepEqual(posts, []);
});

test('EX-03 denies preview and send from an unregistered sender frame', async () => {
  const { broker, senderFrame, posts } = setup();
  const { bindingId } = await prepare(broker, senderFrame);
  const unrelatedFrame = Object.freeze({});

  assert.equal(await broker.createPreview(unrelatedFrame, DRAFT), undefined);
  assert.equal((await broker.send(unrelatedFrame, bindingId)).status, 'denied');
  assert.deepEqual(posts, []);
});

test('EX-03 denies a replaced binding ID from the registered frame', async () => {
  const { broker, senderFrame, posts } = setup();
  const { bindingId } = await prepare(broker, senderFrame);

  assert.equal((await broker.send(senderFrame, `${bindingId}-other`)).status, 'denied');
  assert.deepEqual(posts, []);
});

for (const [change, replaceSurface] of [
  ['closure', () => undefined],
  ['a profile change', (surface) => ({ ...surface, profileId: 'profile-b' })],
  ['a generation change', (surface) => ({ ...surface, generation: 2 })],
  ['a document change', (surface) => ({ ...surface, documentSessionId: 'document-b' })],
]) {
  test(`EX-03 denies the old binding after ${change}`, async () => {
    const { broker, senderFrame, state, posts } = setup();
    const { bindingId } = await prepare(broker, senderFrame);
    state.surface = replaceSurface(state.surface);

    assert.equal((await broker.send(senderFrame, bindingId)).status, 'denied');
    assert.deepEqual(posts, []);
  });
}

test('EX-02 and EX-03 return the known result when a sent binding is repeated', async () => {
  const { broker, senderFrame, posts } = setup();
  const { bindingId } = await prepare(broker, senderFrame);

  const first = await broker.send(senderFrame, bindingId);
  assert.equal(first.status, 'sent');
  assert.equal(posts.length, 1);
  assert.deepEqual(await broker.send(senderFrame, bindingId), first);
  assert.equal(posts.length, 1);
});

test('EX-03 posts once when two sends claim the same binding concurrently', async () => {
  const { broker, senderFrame, posts } = setup();
  const { bindingId } = await prepare(broker, senderFrame);

  const [first, repeated] = await Promise.all([
    broker.send(senderFrame, bindingId),
    broker.send(senderFrame, bindingId),
  ]);

  assert.equal(first.status, 'sent');
  assert.ok(['pending', 'sent'].includes(repeated.status));
  assert.equal(posts.length, 1);
});
