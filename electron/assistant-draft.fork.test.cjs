const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { createContext, Script } = require('node:vm');

const compiler = require('ts-node').register({ transpileOnly: true, preferTsExts: true });
const { createAssistantDialogue } = require('./assistant-exchange/consent-broker.ts');
const { createC1Drafts } = require('./assistant-exchange/c1-drafts.ts');
const { createAssistantDraftChannel } = require('./assistant-exchange/draft-channel.ts');

const SCOPE = { profileId: 'draft-test', generation: 7 };
const KR_A = 'kr:00000000-0000-4000-8000-000000000001';
const KR_B = 'kr:00000000-0000-4000-8000-000000000002';
const INPUT = '  Уточнить измерение 🌱\nна эту неделю  ';
const UPDATED = '  Следующее измерение\nс уточнением  ';
const MISSING = { status: 'missing' };
const OCCUPIED = { status: 'occupied' };
const FAILED = { status: 'failed' };

const openMain = ({ read = async () => MISSING, save = async () => true } = {}) => {
  const sender = {};
  let liveSurface = { senderFrame: sender, documentSessionId: 'test-c1', ...SCOPE };
  const posts = [];
  const readSource = async (_scope, ref) =>
    ref === KR_B ? { kind: 'key-result', text: 'Текущий КР', parentRefs: [] } : undefined;
  const dialogue = createAssistantDialogue({
    getLiveSurface: () => liveSurface,
    getRecipient: () => ({
      providerId: 'test-provider',
      model: 'test-model',
      url: 'https://assistant.invalid/turns',
      method: 'POST',
    }),
    readCredential: async () => 'synthetic',
    readSource,
    post: async (request) => {
      posts.push(request);
      throw new Error('Unexpected POST in the draft workflow');
    },
    registerOffered: async () => {},
  });
  const drafts = createC1Drafts({
    dialogue,
    readSource,
    scope: SCOPE,
    krRef: KR_B,
    store: { read, save },
    isLive: (frame) => liveSurface?.senderFrame === frame,
  });
  return {
    drafts,
    dialogue,
    sender,
    posts,
    close: () => {
      liveSurface = undefined;
      dialogue.revoke();
    },
  };
};

const compileC1 = (name) => {
  const filename = join(__dirname, 'assistant-exchange', name);
  return new Script(compiler.compile(readFileSync(filename, 'utf8'), filename), {
    filename,
  });
};
const renderer = compileC1('renderer.ts');
const statusView = compileC1('c1-status-view.ts');
const html = readFileSync(join(__dirname, 'assistant-exchange', 'index.html'), 'utf8');

class Element {
  constructor(markup) {
    this.hidden = /\bhidden\b/.test(markup);
    this.disabled = /\bdisabled\b/.test(markup);
    this.textContent = '';
    this.dataset = {};
    this.value = '';
    this.listeners = new EventEmitter();
  }

  addEventListener(type, listener) {
    this.listeners.on(type, listener);
  }

  dispatch(type) {
    assert.equal(this.disabled, false);
    assert.equal(this.hidden, false);
    assert.equal(this.listeners.emit(type, { isTrusted: true }), true);
  }

  replaceChildren(...children) {
    assert.deepEqual(children, [], 'draft actions leave the dialogue empty');
  }

  focus() {}
}

const openRenderer = async ({ drafts, dialogue, sender }) => {
  const elements = new Map(
    [...html.matchAll(/<([\w-]+)\s+([^>]*?)\bid="([^"]+)"([^>]*)>/g)].map(
      ([, , beforeId, id, afterId]) => [id, new Element(beforeId + afterId)],
    ),
  );
  const element = (id) => {
    const found = elements.get(id);
    assert.ok(found, `missing C1 element ${id}`);
    return found;
  };
  const context = createContext({
    document: { getElementById: (id) => elements.get(id) ?? null },
    HTMLElement: Element,
    HTMLTextAreaElement: Element,
    HTMLButtonElement: Element,
    HTMLDetailsElement: Element,
    HTMLInputElement: Element,
    setTimeout,
    clearTimeout,
    window: {
      assistantExchange: {
        initializeDraft: () => drafts.initialize(sender),
        retryDraftRead: () => drafts.retryRead(sender),
        acceptDraftReplacement: async () => drafts.acceptReplacement(),
        preview: (text) => drafts.preview(sender, text),
        cancel: async () => drafts.cancel(sender),
        removeKeyResult: async () => drafts.removeKeyResult(sender),
        availability: () => dialogue.getAvailability(),
        dialogue: async () => dialogue.getDialogue(sender),
        send: (id) => dialogue.send(sender, id),
      },
    },
  });
  statusView.runInContext(context);
  renderer.runInContext(context);
  await nextTurn();
  assert.equal(element('draft').disabled, false);
  assert.equal(element('status').textContent, '');
  return {
    element,
    type: (text) => {
      const field = element('draft');
      field.value = text;
      field.dispatch('input');
    },
    click: (id) => element(id).dispatch('click'),
  };
};

const pendingStorage = () => {
  const writes = [];
  return {
    writes,
    save: (input) => {
      const write = Promise.withResolvers();
      writes.push({ input, complete: write.resolve });
      return write.promise;
    },
  };
};

for (const [label, reply, expected] of [
  ['preserves a bare occupied result', OCCUPIED, OCCUPIED],
  [
    'rejects occupied with extra draft data',
    { ...OCCUPIED, input: { text: 'Другой черновик', krRef: KR_A } },
    FAILED,
  ],
]) {
  test(`the C1 draft channel ${label}`, async (t) => {
    const sent = [];
    const contents = { ipc: new EventEmitter() };
    const frame = {
      send: (event, id, request) => {
        sent.push({ event, request });
        contents.ipc.emit(
          'assistant-plugin:draft-reply',
          { sender: contents, senderFrame: frame },
          id,
          reply,
        );
      },
    };
    const channel = createAssistantDraftChannel(contents, SCOPE, () => frame);
    t.after(() => channel.close());

    const result = await channel.store.read(KR_B);
    assert.deepEqual(sent, [
      {
        event: 'assistant-plugin:draft-request',
        request: { operation: 'read', scope: SCOPE, krRef: KR_B },
      },
    ]);
    assert.deepEqual(result, expected);
  });
}

test('a read retry finding an occupied draft requires explicit replacement of the latest input', async () => {
  const reads = [];
  const written = [];
  const main = openMain({
    read: async (krRef) => {
      reads.push(krRef);
      return reads.length === 1 ? FAILED : OCCUPIED;
    },
    save: async (input) => {
      written.push(input);
      return true;
    },
  });
  const { drafts, sender } = main;
  assert.equal((await drafts.initialize(sender)).warning, 'read-failed');
  const first = await drafts.preview(sender, INPUT);
  assert.ok(first.preview);
  assert.deepEqual(written, []);

  const retry = await drafts.retryRead(sender);
  assert.deepEqual(
    { warning: retry.warning, restored: retry.restored, written: [...written] },
    { warning: 'replace-required', restored: undefined, written: [] },
  );
  const current = await drafts.preview(sender, UPDATED);
  assert.equal(current.warning, 'replace-required');
  assert.equal(JSON.parse(current.preview.body).input, UPDATED);
  assert.deepEqual(written, []);

  drafts.acceptReplacement();
  assert.deepEqual(written, []);
  const confirmed = await drafts.preview(sender, UPDATED);
  assert.equal(confirmed.warning, undefined);
  assert.equal(JSON.parse(confirmed.preview.body).input, UPDATED);
  assert.deepEqual(written, [{ text: UPDATED, krRef: KR_B }]);
  assert.deepEqual(reads, [KR_B, KR_B]);
  assert.deepEqual(main.posts, []);
});

test('a clean occupied opening stays empty and asks about replacement only after typing', async () => {
  const written = [];
  const main = openMain({
    read: async () => OCCUPIED,
    save: async (input) => {
      written.push(input);
      return true;
    },
  });
  const view = await openRenderer(main);
  assert.equal(view.element('draft').value, '');
  assert.equal(view.element('draft-warning').textContent, '');
  assert.equal(view.element('draft-action').hidden, true);
  assert.equal(view.element('preview').hidden, true);
  assert.deepEqual(written, []);

  view.type('  ');
  await nextTurn();
  assert.equal(view.element('draft-warning').textContent, '');
  assert.equal(view.element('draft-action').hidden, true);
  assert.deepEqual(written, []);

  view.type(INPUT);
  await nextTurn();
  assert.deepEqual(
    {
      action: view.element('draft-action').textContent,
      hidden: view.element('draft-action').hidden,
      written,
    },
    { action: 'Заменить черновик текущим вводом', hidden: false, written: [] },
  );
  assert.equal(view.element('draft').value, INPUT);
  assert.deepEqual(main.posts, []);
});

test('a read retry finding a truly empty store autosaves the admitted input', async () => {
  const reads = [FAILED, MISSING];
  const written = [];
  const { drafts, sender } = openMain({
    read: async () => reads.shift(),
    save: async (input) => {
      written.push(input);
      return true;
    },
  });
  assert.equal((await drafts.initialize(sender)).warning, 'read-failed');
  assert.ok((await drafts.preview(sender, INPUT)).preview);
  assert.deepEqual(written, []);

  const result = await drafts.retryRead(sender);
  assert.equal(result.warning, undefined);
  assert.equal(result.restored, undefined);
  assert.deepEqual(written, [{ text: INPUT, krRef: KR_B }]);
});

test('cancel keeps the pending input and exposes a separate save failure with a retry', async () => {
  const storage = pendingStorage();
  const main = openMain(storage);
  const view = await openRenderer(main);
  view.type(INPUT);
  await nextTurn();
  assert.equal(storage.writes.length, 1);
  assert.deepEqual(storage.writes[0].input, { text: INPUT, krRef: KR_B });

  view.click('cancel');
  assert.equal(view.element('preview').hidden, true);
  storage.writes[0].complete(false);
  await nextTurn();

  assert.equal(view.element('draft').value, INPUT);
  assert.equal(view.element('preview').hidden, true);
  assert.equal(view.element('body').textContent, '');
  assert.equal(view.element('send').disabled, true);
  assert.deepEqual(main.posts, []);
  const action = view.element('draft-action');
  const warning = view.element('draft-warning');
  assert.deepEqual(
    {
      saveFailureShown: /черновик не сохранён/i.test(warning.textContent),
      action: action.textContent,
      hidden: action.hidden,
      disabled: action.disabled,
    },
    { saveFailureShown: true, action: 'Повторить', hidden: false, disabled: false },
  );
  assert.equal(storage.writes.length, 1);

  view.click('draft-action');
  await nextTurn();
  assert.equal(storage.writes.length, 2);
  assert.deepEqual(storage.writes[1].input, { text: INPUT, krRef: KR_B });
  storage.writes[1].complete(true);
  await nextTurn();
  assert.equal(view.element('draft-warning').textContent, '');
  assert.equal(view.element('draft-action').hidden, true);
  assert.deepEqual(main.posts, []);
});

for (const [label, change, nextInput] of [
  ['new input', (view) => view.type(UPDATED), { text: UPDATED, krRef: KR_B }],
  ['removing the key result', (view) => view.click('remove-key-result'), { text: INPUT }],
]) {
  test(`cancel suppresses the old save failure after ${label}`, async () => {
    const storage = pendingStorage();
    const main = openMain(storage);
    const view = await openRenderer(main);
    view.type(INPUT);
    await nextTurn();
    assert.equal(storage.writes.length, 1);

    view.click('cancel');
    change(view);
    await nextTurn();
    assert.equal(storage.writes.length, 2);
    assert.deepEqual(storage.writes[1].input, nextInput);
    storage.writes[0].complete(false);
    await nextTurn();
    assert.equal(view.element('draft-warning').textContent, '');
    assert.equal(view.element('draft-action').hidden, true);

    storage.writes[1].complete(true);
    await nextTurn();
    assert.equal(view.element('draft').value, nextInput.text);
    assert.equal(view.element('preview').hidden, false);
    assert.equal(JSON.parse(view.element('body').textContent).input, nextInput.text);
    assert.equal(view.element('draft-warning').textContent, '');
    assert.deepEqual(main.posts, []);
  });
}

test('a closed sender receives no late draft warning or preview from a pending save', async () => {
  const storage = pendingStorage();
  const main = openMain(storage);
  const view = await openRenderer(main);
  view.type(INPUT);
  await nextTurn();
  assert.equal(storage.writes.length, 1);

  view.click('cancel');
  main.close();
  storage.writes[0].complete(false);
  await nextTurn();
  assert.equal(view.element('draft-warning').textContent, '');
  assert.equal(view.element('draft-action').hidden, true);
  assert.equal(view.element('preview').hidden, true);
  assert.deepEqual(main.posts, []);
});

test('an earlier successful save cannot clear the failure of the latest cancelled preview', async () => {
  const storage = pendingStorage();
  const main = openMain(storage);
  const view = await openRenderer(main);
  view.type(INPUT);
  await nextTurn();
  assert.equal(storage.writes.length, 1);
  view.click('cancel');

  view.type(UPDATED);
  await nextTurn();
  assert.equal(storage.writes.length, 2);
  view.click('cancel');
  storage.writes[1].complete(false);
  await nextTurn();
  const warning = view.element('draft-warning').textContent;
  storage.writes[0].complete(true);
  await nextTurn();

  assert.equal(view.element('draft').value, UPDATED);
  assert.equal(view.element('preview').hidden, true);
  assert.equal(view.element('send').disabled, true);
  assert.deepEqual(main.posts, []);
  assert.match(warning, /черновик не сохранён/i);
  assert.equal(view.element('draft-warning').textContent, warning);
  assert.equal(view.element('draft-action').hidden, false);
});

test('a permitted local draft can be saved and restored when its full preview is too large', async () => {
  const text = 'x'.repeat(256 * 1024);
  const input = { text, krRef: KR_B };
  const written = [];
  const first = openMain({
    save: async (draft) => {
      written.push(draft);
      return true;
    },
  });
  await first.drafts.initialize(first.sender);
  assert.equal((await first.drafts.preview(first.sender, text)).preview, undefined);
  assert.deepEqual(written, [input]);
  const reopened = openMain({ read: async () => ({ status: 'found', input }) });
  const restored = await reopened.drafts.initialize(reopened.sender);
  assert.deepEqual(restored.restored, { text, preview: undefined });
  assert.equal(restored.warning, undefined);
  assert.deepEqual(reopened.posts, []);
});
