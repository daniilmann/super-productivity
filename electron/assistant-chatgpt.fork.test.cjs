const assert = require('node:assert/strict');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { test } = require('node:test');

require('ts-node').register({ transpileOnly: true, preferTsExts: true });

const { createAssistantDialogue } = require('./assistant-exchange/assistant-dialogue.ts');
const {
  CHATGPT_RECIPIENT,
  postChatGptTurn,
  prepareChatGptTurn,
} = require('./assistant-exchange/chatgpt-responses.ts');

const TEXT = 'Синтетическое измерение 12.5.';
const KR = 'synthetic-kr';
const START = TEXT.indexOf('12.5');
const MEASUREMENT = JSON.stringify({
  observations: [],
  assumptions: [],
  proposals: [
    {
      kind: 'kr-measurement',
      value: 12.5,
      krRef: KR,
      quoteRef: { start: START, end: START + 4 },
    },
  ],
});
const REPLY = JSON.stringify({ observations: [], assumptions: [], proposals: [] });
const frame = {};
const surface = {
  senderFrame: frame,
  documentSessionId: 'test',
  profileId: 'test',
  generation: 1,
};

const fixture = (t, stream) => {
  let account = { binding: 'first', label: 'Первый тестовый аккаунт' };
  const requests = [];
  const offers = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    requests.push({ url, ...request, body: Buffer.from(request.body) });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const dialogue = createAssistantDialogue({
    getLiveSurface: () => surface,
    getRecipient: () => CHATGPT_RECIPIENT,
    readCredential: async () => 'local-test-value',
    oauth: { getAccount: () => account },
    prepareTurn: prepareChatGptTurn,
    post: postChatGptTurn,
    readSource: async (_scope, ref) =>
      ref === KR
        ? { kind: 'key-result', text: 'Synthetic KR', parentRefs: [] }
        : undefined,
    registerOffered: async (offer) => {
      offers.push(offer);
    },
  });
  return {
    dialogue,
    requests,
    offers,
    signOut: () => {
      account = undefined;
    },
    changeAccount: () => {
      account = { binding: 'second', label: 'Второй тестовый аккаунт' };
    },
    preview: (krRef) =>
      dialogue.updateDraft(frame, { text: TEXT, ...(krRef && { krRef }) }),
  };
};

const settled = async (dialogue, bindingId) => {
  for (let check = 0; check < 30; check++) {
    const result = dialogue.getStatus(frame, bindingId);
    if (result.status !== 'pending') return result;
    await nextTurn();
  }
  assert.fail('The request did not settle');
};

const event = (data) => `data: ${JSON.stringify(data)}\r\n\r\n`;
const completed = event({
  type: 'response.completed',
  response: {
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: REPLY }],
      },
    ],
  },
});

test('ChatGPT OAuth binds the visible account and exact preview to one POST', async (t) => {
  const split = completed.indexOf('response.completed') + 10;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(completed.slice(0, split)));
      controller.enqueue(Buffer.from(completed.slice(split)));
      controller.close();
    },
  });
  const { dialogue, requests, preview, changeAccount } = fixture(t, stream);
  const stale = await preview();
  assert.equal(stale.accountLabel, 'Первый тестовый аккаунт');
  changeAccount();
  assert.deepEqual(await dialogue.send(frame, stale.bindingId), { status: 'denied' });
  assert.equal(requests.length, 0);

  const next = await preview();
  assert.equal(next.accountLabel, 'Второй тестовый аккаунт');
  const body = JSON.parse(next.body);
  assert.equal(JSON.parse(body.input[0].content).input, TEXT);
  assert.equal(body.store, false);
  assert.equal(body.stream, true);
  assert.ok(!Object.hasOwn(body, 'tools'));
  await Promise.all([
    dialogue.send(frame, next.bindingId),
    dialogue.send(frame, next.bindingId),
  ]);
  assert.deepEqual(await settled(dialogue, next.bindingId), { status: 'sent' });
  assert.deepEqual(await dialogue.send(frame, next.bindingId), { status: 'sent' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, CHATGPT_RECIPIENT.url);
  assert.equal(requests[0].method, 'POST');
  assert.deepEqual(requests[0].body, Buffer.from(next.body));
  assert.equal(dialogue.getDialogue(frame).turns.length, 1);
});

for (const ending of ['EOF', 'stream error']) {
  test(`ChatGPT ${ending} after a plausible measurement preserves input without a turn, offer, or retry`, async (t) => {
    const delta = event({ type: 'response.output_text.delta', delta: MEASUREMENT });
    let emitted = false;
    const stream = new ReadableStream({
      pull(controller) {
        if (!emitted) {
          controller.enqueue(Buffer.from(delta));
          emitted = true;
        } else if (ending === 'EOF') {
          controller.close();
        } else {
          controller.error(new Error('synthetic connection reset'));
        }
      },
    });
    const { dialogue, requests, offers, preview } = fixture(t, stream);
    const { bindingId } = await preview(KR);
    assert.deepEqual(await dialogue.send(frame, bindingId), { status: 'pending' });
    const result = { status: 'failed', reason: 'incomplete-response' };
    assert.deepEqual(await settled(dialogue, bindingId), result);
    assert.deepEqual(await dialogue.send(frame, bindingId), result);
    assert.equal(requests.length, 1);
    assert.deepEqual(offers, []);
    const view = dialogue.getDialogue(frame);
    assert.deepEqual(view.turns, []);
    assert.equal(view.draft, TEXT);
  });
}

test('local drafting and restoration can prepare while signed out', async (t) => {
  const { dialogue, requests, preview, signOut } = fixture(t, completed);
  signOut();
  const restored = await preview();
  assert.equal(restored.accountLabel, undefined);
  assert.equal(dialogue.getDialogue(frame).draft, TEXT);
  assert.equal((await dialogue.getAvailability()).status, 'unavailable');
  assert.deepEqual(await dialogue.send(frame, restored.bindingId), { status: 'denied' });
  assert.equal(requests.length, 0);
});

test('ChatGPT accepts a completed stream without a Content-Type header', async (t) => {
  const response = new Response(Buffer.from(completed));
  assert.equal(response.headers.get('Content-Type'), null);
  t.mock.method(globalThis, 'fetch', async () => response);
  const result = await postChatGptTurn(
    { recipient: CHATGPT_RECIPIENT, body: Buffer.from('{}') },
    'local-test-value',
  );
  assert.equal(result.status, 200);
  assert.equal(Buffer.from(result.body).toString('utf8'), REPLY);
});

test('ChatGPT rejects an explicit non-SSE media type even with a completed event', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(Buffer.from(completed), {
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  const result = await postChatGptTurn(
    { recipient: CHATGPT_RECIPIENT, body: Buffer.from('{}') },
    'local-test-value',
  );
  assert.equal(result.status, 502);
  assert.equal(result.body.byteLength, 0);
});
