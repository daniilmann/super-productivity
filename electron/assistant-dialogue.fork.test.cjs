const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');

require('ts-node').register({ transpileOnly: true, preferTsExts: true });

const { createAssistantDialogue } = require('./assistant-exchange/consent-broker.ts');

const RECIPIENT = Object.freeze({
  providerId: 'synthetic-provider',
  model: 'synthetic-model',
  url: 'https://assistant.invalid/turns',
  method: 'POST',
});
const TIMEOUT_MS = 120_000;
const FIRST_INPUT = 'What does the current measurement show?';
const INPUT = '🌱 Cafe\u0301\nMeasured 12. The previous reading was 13.';
const OTHER_INPUT = 'Update the context before I send.';
const KR = 'selected-kr';
const OTHER_KR = 'unselected-kr';
const JOURNAL = 'private-journal';
const MIXED = 'combined-transfer';
const LOST_LABEL = 'transfer-without-lineage';
const DERIVATIVE = 'edited-reply';
const OBSERVATION = 'The previous measurement provides context.';
const ASSUMPTION = 'A second measurement may help.';

const quoteRef = (text) => {
  const start = INPUT.indexOf(text);
  assert.notEqual(start, -1);
  return { start, end: start + text.length };
};

const response = (proposals = []) => ({
  observations: [{ text: OBSERVATION, sourceRef: KR }],
  assumptions: [{ text: ASSUMPTION }],
  proposals,
});

const measurement = (fields = {}) => ({
  kind: 'kr-measurement',
  krRef: KR,
  quoteRef: quoteRef('12'),
  value: 12,
  ...fields,
});

const setup = () => {
  const senderFrame = {};
  const initialSurface = {
    senderFrame,
    documentSessionId: 'original',
    profileId: 'test',
    generation: 1,
  };
  const state = { surface: initialSurface };
  const sources = new Map([
    ['goal', { kind: 'goal', text: 'Measure progress', parentRefs: [] }],
    [KR, { kind: 'key-result', text: 'Measure the reduction', parentRefs: ['goal'] }],
    [OTHER_KR, { kind: 'key-result', text: 'Measure something else', parentRefs: [] }],
    [JOURNAL, { kind: 'journal', text: 'Private entry', parentRefs: [] }],
    [MIXED, { kind: 'transfer', text: 'Combined excerpt', parentRefs: [KR, JOURNAL] }],
    [LOST_LABEL, { kind: 'transfer', text: 'Excerpt without a source', parentRefs: [] }],
    ['private-reply', { kind: 'reply', text: 'Summary', parentRefs: [JOURNAL] }],
    [
      'copied-reply',
      { kind: 'transfer', text: 'Copied summary', parentRefs: ['private-reply'] },
    ],
    [
      DERIVATIVE,
      { kind: 'reply', text: 'Reworded summary', parentRefs: ['copied-reply'] },
    ],
  ]);
  const posts = [];
  const offered = [];
  const adapter = {
    post: async ({ recipient, body }, credential) => {
      const delivery = Promise.withResolvers();
      assert.ok(body instanceof Uint8Array);
      posts.push({ recipient, body: Buffer.from(body), credential, delivery });
      return delivery.promise;
    },
  };
  const registration = {
    admit: async (offer) => {
      offered.push(structuredClone(offer));
    },
  };
  const provenance = {
    read: async (_scope, sourceRef) => sources.get(sourceRef),
  };

  /** @type {Parameters<typeof createAssistantDialogue>[0]} */
  const ports = {
    getLiveSurface: () => state.surface,
    getRecipient: () => RECIPIENT,
    readCredential: async () => 'synthetic',
    readSource: (scope, sourceRef) => provenance.read(scope, sourceRef),
    post: (request, credential) => adapter.post(request, credential),
    registerOffered: (offer) => registration.admit(offer),
    turnTimeoutMs: TIMEOUT_MS,
  };
  const dialogue = createAssistantDialogue(ports);
  return {
    dialogue,
    ports,
    senderFrame,
    state,
    sources,
    provenance,
    posts,
    offered,
    registration,
  };
};

const prepare = async (fixture, draft = { text: INPUT, krRef: KR }) => {
  const preview = await fixture.dialogue.updateDraft(fixture.senderFrame, draft);
  assert.equal(
    typeof preview?.bindingId,
    'string',
    'trusted draft must have a consent ID',
  );
  assert.ok(preview.bindingId.length > 0);
  return preview;
};

const postFor = async (fixture, bindingId, index = 0) => {
  void fixture.dialogue.send(fixture.senderFrame, bindingId);
  await nextTurn();
  assert.ok(fixture.posts[index], 'confirming the displayed ID must dispatch a POST');
  return fixture.posts[index];
};

const deliver = async (post, data) => {
  post.delivery.resolve({ status: 200, body: Buffer.from(JSON.stringify(data), 'utf8') });
  await nextTurn();
};

const assertStatus = (fixture, id, status) => {
  assert.equal(fixture.dialogue.getStatus(fixture.senderFrame, id).status, status);
};

const assertNoReply = ({ dialogue, senderFrame }) => {
  const { turns } = dialogue.getDialogue(senderFrame);
  assert.deepEqual(
    turns.filter(({ response }) => response !== undefined),
    [],
  );
};

test('a second confirmed turn retains the selected source and offers only the exact owner measurement', async () => {
  const fixture = setup();
  const { dialogue, senderFrame, posts, offered, state } = fixture;

  const first = await prepare(fixture, { text: FIRST_INPUT, krRef: KR });
  assert.equal(posts.length, 0);
  const firstPost = await postFor(fixture, first.bindingId);
  assert.deepEqual(firstPost.body, Buffer.from(first.body, 'utf8'));
  await deliver(firstPost, response());
  assertStatus(fixture, first.bindingId, 'sent');
  assert.deepEqual(offered, []);

  const second = await prepare(fixture, {
    text: INPUT,
    krRef: KR,
    historyTurnIds: [first.bindingId],
  });
  assert.notEqual(second.bindingId, first.bindingId);
  assert.equal(second.recipient.url, RECIPIENT.url);
  const outbound = JSON.parse(second.body);
  assert.equal(outbound.input, INPUT);
  assert.deepEqual(outbound.context, [{ ref: KR, text: 'Measure the reduction' }]);
  assert.deepEqual(
    outbound.history.map(({ turnId }) => turnId),
    [first.bindingId],
  );
  assert.equal(outbound.history[0].input, FIRST_INPUT);
  assert.equal(outbound.history[0].response.observations[0].sourceRef, KR);
  assert.equal(posts.length, 1);

  const post = await postFor(fixture, second.bindingId, 1);
  assert.deepEqual(post.recipient, RECIPIENT);
  assert.deepEqual(post.body, Buffer.from(second.body, 'utf8'));
  assert.equal(post.credential, 'synthetic');

  const result = response([measurement()]);
  await deliver(post, result);
  assertStatus(fixture, second.bindingId, 'sent');
  assert.deepEqual(dialogue.getDialogue(senderFrame).turns, [
    { turnId: first.bindingId, input: FIRST_INPUT, response: response() },
    { turnId: second.bindingId, input: INPUT, response: result },
  ]);
  assert.equal(offered.length, 1);
  const { offeredAtUtc, ...offer } = offered[0];
  assert.equal(new Date(offeredAtUtc).toISOString(), offeredAtUtc);
  assert.deepEqual(offer, {
    turnId: second.bindingId,
    krRef: KR,
    quoteRef: quoteRef('12'),
    value: 12,
    agent: { providerId: RECIPIENT.providerId, model: RECIPIENT.model },
  });

  assert.deepEqual(await dialogue.send(senderFrame, first.bindingId), { status: 'sent' });
  assert.deepEqual(await dialogue.send(senderFrame, second.bindingId), {
    status: 'sent',
  });
  assertStatus(fixture, first.bindingId, 'sent');
  assertStatus(fixture, second.bindingId, 'sent');
  assert.equal(offered.length, 1);
  assert.equal(posts.length, 2);

  const previousSurface = state.surface;
  state.surface = undefined;
  assert.equal(dialogue.getDialogue(senderFrame), undefined);
  const replacement = {
    ...previousSurface,
    senderFrame: {},
    documentSessionId: 'replacement',
  };
  state.surface = replacement;
  assert.deepEqual(dialogue.getDialogue(replacement.senderFrame).turns, []);
  assert.deepEqual(dialogue.getStatus(replacement.senderFrame, second.bindingId), {
    status: 'denied',
  });
  assert.equal(offered.length, 1);
});

for (const [label, transferRef] of [
  ['journal material', JOURNAL],
  ['a mixed internal transfer', MIXED],
  ['an internal transfer without a provenance label', LOST_LABEL],
  ['an edited derivative of a forbidden reply', DERIVATIVE],
]) {
  test(`trusted input rejects ${label} before consent or registration`, async () => {
    const fixture = setup();
    const previous = await prepare(fixture);
    const rejected = await fixture.dialogue.updateDraft(fixture.senderFrame, {
      text: OTHER_INPUT,
      krRef: KR,
      transferRef,
    });

    assert.equal(rejected, undefined);
    assert.deepEqual(
      await fixture.dialogue.send(fixture.senderFrame, previous.bindingId),
      {
        status: 'denied',
      },
    );
    assert.equal(fixture.dialogue.getDialogue(fixture.senderFrame).draft, INPUT);
    assert.deepEqual(fixture.dialogue.getDialogue(fixture.senderFrame).turns, []);
    assert.deepEqual(fixture.posts, []);
    assert.deepEqual(fixture.offered, []);
  });
}

test('a renderer source label cannot prove provenance or supply trusted input', async () => {
  const fixture = setup();
  const { dialogue, senderFrame } = fixture;
  const previous = await prepare(fixture);
  const fields = {
    text: OTHER_INPUT,
    krRef: KR,
    transferRef: LOST_LABEL,
    source: 'key-result',
  };

  assert.equal(await dialogue.updateDraft({}, { text: INPUT, krRef: KR }), undefined);
  assert.deepEqual(await dialogue.send({}, previous.bindingId), { status: 'denied' });
  assert.equal(await dialogue.updateDraft(senderFrame, fields), undefined);
  assert.deepEqual(await dialogue.send(senderFrame, previous.bindingId), {
    status: 'denied',
  });
  assert.deepEqual(fixture.posts, []);
  assert.deepEqual(fixture.offered, []);
});

test('confirmation rechecks the full provenance of the shown context before POST', async () => {
  const fixture = setup();
  const { dialogue, senderFrame, sources } = fixture;
  const preview = await prepare(fixture);
  const goal = sources.get('goal');
  sources.set('goal', { ...goal, parentRefs: [JOURNAL] });

  assert.deepEqual(await dialogue.send(senderFrame, preview.bindingId), {
    status: 'denied',
  });
  assertStatus(fixture, preview.bindingId, 'denied');
  assert.deepEqual(fixture.posts, []);
  assert.deepEqual(fixture.offered, []);
});

for (const [label, data] of [
  ['an extra field', { ...response([measurement()]), extra: true }],
  ['a tool instruction', response([measurement(), { kind: 'tool', name: 'read-more' }])],
  ['write permission', response([measurement({ writePermission: true })])],
  [
    'free-form proposal text with a false quotation',
    response([measurement({ value: ASSUMPTION, quoteRef: { start: 0, end: 1 } })]),
  ],
  [
    'free-form proposal text with the correct quotation',
    response([measurement({ value: ASSUMPTION })]),
  ],
  [
    'an unsupported proposal type',
    response([measurement({ kind: 'replace-measurement' })]),
  ],
  ['a value found elsewhere in the owner input', response([measurement({ value: 13 })])],
  [
    'a quotation outside the owner input',
    response([measurement({ quoteRef: { start: INPUT.length, end: INPUT.length + 2 } })]),
  ],
  [
    'a measurement for an unselected key result',
    response([measurement({ krRef: OTHER_KR })]),
  ],
  [
    'an observation from an unselected source',
    {
      ...response([measurement()]),
      observations: [{ text: OBSERVATION, sourceRef: OTHER_KR }],
    },
  ],
]) {
  test(`the response boundary rejects ${label}`, async () => {
    const fixture = setup();
    const { dialogue, senderFrame, posts, offered } = fixture;
    const { bindingId } = await prepare(fixture);
    const post = await postFor(fixture, bindingId);

    await deliver(post, data);

    assert.deepEqual(dialogue.getStatus(senderFrame, bindingId), {
      status: 'failed',
      reason: 'invalid-response',
    });
    assert.equal(dialogue.getDialogue(senderFrame).draft, INPUT);
    assertNoReply(fixture);
    assert.deepEqual(offered, []);
    assert.equal(posts.length, 1);
  });
}

test('the response boundary rejects malformed JSON bytes', async () => {
  const fixture = setup();
  const { dialogue, senderFrame, posts, offered } = fixture;
  const { bindingId } = await prepare(fixture);
  const post = await postFor(fixture, bindingId);

  post.delivery.resolve({ status: 200, body: Buffer.from('{"proposals":', 'utf8') });
  await nextTurn();

  assert.deepEqual(dialogue.getStatus(senderFrame, bindingId), {
    status: 'failed',
    reason: 'invalid-response',
  });
  assert.equal(dialogue.getDialogue(senderFrame).draft, INPUT);
  assertNoReply(fixture);
  assert.deepEqual(offered, []);
  assert.equal(posts.length, 1);
});

for (const [httpStatus, reason] of [
  [307, 'redirect'],
  [503, 'provider-error'],
]) {
  test(`provider HTTP ${httpStatus} leaves the input available and never replays the POST`, async () => {
    const fixture = setup();
    const { dialogue, senderFrame, posts, offered } = fixture;
    const { bindingId } = await prepare(fixture);
    const post = await postFor(fixture, bindingId);

    post.delivery.resolve({
      status: httpStatus,
      body: Buffer.from(JSON.stringify(response([measurement()]))),
    });
    await nextTurn();
    assert.deepEqual(dialogue.getStatus(senderFrame, bindingId), {
      status: 'failed',
      reason,
    });
    await dialogue.send(senderFrame, bindingId);
    assert.equal(dialogue.getDialogue(senderFrame).draft, INPUT);
    assert.equal(posts.length, 1);
    assert.deepEqual(offered, []);
  });
}

test('a lost transport response keeps the original dispatch unknown', async () => {
  const fixture = setup();
  const { dialogue, senderFrame, posts, offered } = fixture;
  const { bindingId } = await prepare(fixture);
  const post = await postFor(fixture, bindingId);

  post.delivery.reject(new Error('synthetic connection closed after dispatch'));
  await nextTurn();

  assertStatus(fixture, bindingId, 'unknown');
  assert.deepEqual(await dialogue.send(senderFrame, bindingId), { status: 'unknown' });
  assert.equal(dialogue.getDialogue(senderFrame).draft, INPUT);
  assert.equal(posts.length, 1);
  assert.deepEqual(offered, []);
});

test('a long-lived session returns pending before the provider and polls the same ID', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 0, 1) });
  const fixture = setup();
  const { dialogue, senderFrame, posts, offered } = fixture;
  assert.deepEqual(dialogue.getDialogue(senderFrame).turns, []);
  t.mock.timers.tick(5 * 60_000 + 1);

  const preview = await prepare(fixture);
  const shownBytes = Buffer.from(preview.body, 'utf8');
  const id = preview.bindingId;
  let received;
  const confirmation = Promise.resolve(dialogue.send(senderFrame, id)).then((status) => {
    received = status;
  });
  await nextTurn();
  assert.deepEqual(received, { status: 'pending' });
  await confirmation;
  assert.deepEqual(posts[0].body, shownBytes);
  assert.equal(preview.bindingId, id);

  t.mock.timers.tick(30_001);
  assertStatus(fixture, id, 'pending');
  assert.equal(dialogue.getDialogue(senderFrame).draft, INPUT);
  assert.deepEqual(offered, []);

  await deliver(posts[0], response([measurement()]));
  assertStatus(fixture, id, 'sent');
  assert.deepEqual(
    dialogue.getDialogue(senderFrame).turns.map(({ turnId }) => turnId),
    [id],
  );
  assert.deepEqual(
    offered.map(({ turnId }) => turnId),
    [id],
  );
  assert.equal(posts.length, 1);
});

test(
  'losing the send receipt leaves a pollable outcome and one POST across repeat and restart',
  { timeout: 5000 },
  async () => {
    const fixture = setup();
    const { dialogue, ports, senderFrame, posts, offered } = fixture;
    const { bindingId } = await prepare(fixture);

    void dialogue.send(senderFrame, bindingId);
    await nextTurn();
    assert.equal(posts.length, 1);
    assertStatus(fixture, bindingId, 'pending');
    assert.deepEqual(await dialogue.send(senderFrame, bindingId), { status: 'pending' });
    assert.equal(posts.length, 1);

    await deliver(posts[0], response([measurement()]));
    assertStatus(fixture, bindingId, 'sent');
    assert.deepEqual(await dialogue.send(senderFrame, bindingId), { status: 'sent' });
    assert.deepEqual(
      offered.map(({ turnId }) => turnId),
      [bindingId],
    );

    const restarted = createAssistantDialogue(ports);
    await nextTurn();
    await restarted.send(senderFrame, bindingId);
    assert.equal(posts.length, 1);
    assert.equal(offered.length, 1);
  },
);

test('timeout preserves unknown for the same ID after a late success and never repeats POST', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 0, 1) });
  const fixture = setup();
  const { dialogue, senderFrame, posts, offered } = fixture;
  const { bindingId } = await prepare(fixture);
  const post = await postFor(fixture, bindingId);
  assertStatus(fixture, bindingId, 'pending');

  t.mock.timers.tick(TIMEOUT_MS + 1);
  await nextTurn();
  assertStatus(fixture, bindingId, 'unknown');
  assert.deepEqual(await dialogue.send(senderFrame, bindingId), { status: 'unknown' });
  assert.equal(dialogue.getDialogue(senderFrame).draft, INPUT);
  assert.equal(posts.length, 1);

  await deliver(post, response([measurement()]));
  assertStatus(fixture, bindingId, 'unknown');
  assertNoReply(fixture);
  assert.equal(posts.length, 1);
  assert.deepEqual(offered, []);
});

test('revocation before the provider reply admits no offer', async () => {
  const fixture = setup();
  const { dialogue, senderFrame, posts, offered } = fixture;
  const { bindingId } = await prepare(fixture);
  const post = await postFor(fixture, bindingId);
  dialogue.cancel(senderFrame, bindingId);

  await deliver(post, response([measurement()]));

  assert.deepEqual(offered, []);
  assert.equal(posts.length, 1);
  assertNoReply(fixture);
});

test('replacing the document rejects the old ID and keeps its reply out of the new session', async () => {
  const fixture = setup();
  const { dialogue, state, posts, offered } = fixture;
  const old = await prepare(fixture);
  const post = await postFor(fixture, old.bindingId);
  const newFrame = {};
  state.surface = {
    ...state.surface,
    senderFrame: newFrame,
    documentSessionId: 'replacement',
  };
  const next = await dialogue.updateDraft(newFrame, { text: OTHER_INPUT, krRef: KR });
  assert.notEqual(next.bindingId, old.bindingId);

  await deliver(post, response([measurement()]));

  assert.deepEqual(dialogue.getStatus(newFrame, old.bindingId), { status: 'denied' });
  assert.deepEqual(await dialogue.send(newFrame, old.bindingId), { status: 'denied' });
  assert.equal(dialogue.getDialogue(newFrame).draft, OTHER_INPUT);
  assert.deepEqual(dialogue.getDialogue(newFrame).turns, []);
  assert.deepEqual(offered, []);
  assert.equal(posts.length, 1);
});

test('a newer draft supersedes the pending reply without replacing the new input', async () => {
  const fixture = setup();
  const { dialogue, senderFrame, posts, offered } = fixture;
  const old = await prepare(fixture);
  const post = await postFor(fixture, old.bindingId);
  const next = await prepare(fixture, { text: OTHER_INPUT, krRef: KR });

  await deliver(post, response([measurement()]));

  assert.notEqual(next.bindingId, old.bindingId);
  assert.equal(dialogue.getDialogue(senderFrame).draft, OTHER_INPUT);
  assertNoReply(fixture);
  assert.deepEqual(offered, []);
  const nextPost = await postFor(fixture, next.bindingId, 1);
  assert.deepEqual(nextPost.body, Buffer.from(next.body, 'utf8'));
  assert.equal(JSON.parse(next.body).input, OTHER_INPUT);
  await deliver(nextPost, response());
  assertStatus(fixture, next.bindingId, 'sent');
  assert.equal(posts.length, 2);
});

test('revocation during the final source lookup prevents registration of a parsed reply', async () => {
  const fixture = setup();
  const { dialogue, senderFrame, sources, provenance, offered } = fixture;
  const { bindingId } = await prepare(fixture);
  const post = await postFor(fixture, bindingId);
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  provenance.read = async (_scope, ref) => {
    if (ref === KR) {
      ready.resolve();
      await resume.promise;
    }
    return sources.get(ref);
  };

  try {
    await deliver(post, response([measurement()]));
    assert.equal(
      await Promise.race([ready.promise.then(() => true), nextTurn(false)]),
      true,
    );
    assert.deepEqual(offered, []);
    dialogue.cancel(senderFrame, bindingId);
  } finally {
    resume.resolve();
  }
  await nextTurn();

  assert.deepEqual(offered, []);
  assertNoReply(fixture);
});

test('revocation after admission allows only the already admitted offer to finish', async () => {
  const fixture = setup();
  const { dialogue, senderFrame, registration, offered } = fixture;
  const finish = Promise.withResolvers();
  const completed = [];
  const admit = registration.admit;
  registration.admit = async (offer) => {
    await admit(offer);
    await finish.promise;
    completed.push(offer.turnId);
  };
  const { bindingId } = await prepare(fixture);
  const post = await postFor(fixture, bindingId);

  try {
    await deliver(post, response([measurement()]));
    assert.deepEqual(
      offered.map(({ turnId }) => turnId),
      [bindingId],
    );
    assert.deepEqual(completed, []);
    dialogue.cancel(senderFrame, bindingId);
  } finally {
    finish.resolve();
  }
  await nextTurn();

  assert.deepEqual(completed, [bindingId]);
  assert.equal(offered.length, 1);
  assertNoReply(fixture);
});
