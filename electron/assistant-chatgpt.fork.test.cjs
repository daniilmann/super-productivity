const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { test } = require('node:test');

require('ts-node').register({ transpileOnly: true, preferTsExts: true });

const { createAssistantDialogue } = require('./assistant-exchange/assistant-dialogue.ts');
const { createC1Drafts } = require('./assistant-exchange/c1-drafts.ts');
const { bindC1OAuth, createC1Commands } = require('./assistant-exchange/c1-ipc.ts');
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

const oauthProvider = (t) => {
  const issuer = 'https://auth.openai.com';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const keys = `${issuer}/fixture-keys`;
  const loopbackFetch = globalThis.fetch;
  const posts = [];
  const renewals = [];
  let browserChoice;
  let authorization;
  const electronPath = require.resolve('electron');
  const originalElectron = require.cache[electronPath];
  require.cache[electronPath] = {
    loaded: true,
    exports: {
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.from(value),
        decryptString: (bytes) => bytes.toString('utf8'),
      },
      shell: {
        openExternal: async (target) => {
          const authorize = new URL(target);
          assert.equal(
            authorize.origin + authorize.pathname,
            `${issuer}/api/accounts/authorize`,
          );
          const callback = new URL(authorize.searchParams.get('redirect_uri'));
          assert.equal(callback.origin, `http://127.0.0.1:${callback.port}`);
          assert.equal(callback.pathname, '/auth/callback');
          callback.searchParams.set('state', authorize.searchParams.get('state'));
          const requestedClient = authorize.searchParams.get('client_id');
          const dynamic = requestedClient === 'dynamic_agent_client';
          authorization = { authorize, requestedClient, callbackStatus: undefined };
          if (dynamic || requestedClient === browserChoice.clientId) {
            callback.searchParams.set('code', 'synthetic-code');
            if (dynamic) callback.searchParams.set('client_id', browserChoice.clientId);
          } else {
            callback.searchParams.set('error', 'access_denied');
          }
          const response = await loopbackFetch(callback, { redirect: 'error' });
          authorization.callbackStatus = response.status;
          await response.text();
        },
      },
    },
  };
  const { createChatGptRuntime } = require('./assistant-exchange/chatgpt-runtime.ts');
  t.after(() => {
    delete require.cache[require.resolve('./assistant-exchange/chatgpt-runtime.ts')];
    if (originalElectron) require.cache[electronPath] = originalElectron;
    else delete require.cache[electronPath];
  });
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (url === CHATGPT_RECIPIENT.url) {
      posts.push(request);
      return new Response(Buffer.from(completed));
    }
    if (url === `${issuer}/.well-known/openid-configuration`) {
      return Response.json({ issuer, jwks_uri: keys });
    }
    if (url === keys) {
      return Response.json({
        keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture' }],
      });
    }
    assert.equal(url, `${issuer}/api/accounts/oauth/token`);
    assert.equal(request.method, 'POST');
    const form = request.body;
    const clientId = form.get('client_id');
    if (form.get('grant_type') === 'refresh_token') {
      renewals.push({ clientId, refreshToken: form.get('refresh_token') });
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('code'), 'synthetic-code');
    assert.equal(clientId, browserChoice.clientId);
    const { searchParams } = authorization.authorize;
    assert.equal(form.get('redirect_uri'), searchParams.get('redirect_uri'));
    assert.equal(searchParams.get('code_challenge_method'), 'S256');
    assert.equal(
      createHash('sha256').update(form.get('code_verifier')).digest('base64url'),
      searchParams.get('code_challenge'),
    );
    const claims = {
      iss: issuer,
      aud: clientId,
      exp: Math.floor(Date.now() / 1000) + 600,
      nonce: searchParams.get('nonce'),
      sub: browserChoice.subject,
      email: browserChoice.label,
    };
    const jwt = `${encode({ alg: 'RS256', kid: 'fixture' })}.${encode(claims)}`;
    const signature = sign('RSA-SHA256', Buffer.from(jwt), privateKey).toString(
      'base64url',
    );
    return Response.json({
      token_type: 'Bearer',
      expires_in: 120,
      scope: 'chatgpt.tokens.use.direct',
      access_token: `access-${browserChoice.subject}`,
      refresh_token: `refresh-${browserChoice.subject}`,
      id_token: `${jwt}.${signature}`,
    });
  });
  return {
    createChatGptRuntime,
    posts,
    renewals,
    chooseAccount: (account) => {
      browserChoice = account;
      authorization = undefined;
    },
    getAuthorization: () => authorization,
  };
};

test('C1 switches ChatGPT registrations and preserves identity when reauthorizing a revoked lease', async (t) => {
  const profile = mkdtempSync(join(tmpdir(), 'assistant-chatgpt-test-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const provider = oauthProvider(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const trust = 'a'.repeat(64);
  const runtime = provider.createChatGptRuntime(profile);
  const getLiveSurface = () => surface;
  const dialogue = createAssistantDialogue({
    ...runtime,
    getLiveSurface,
    readCredential: (scope, recipient) => runtime.readCredential(scope, recipient, trust),
    getTrustBinding: () => trust,
  });
  let savedDraft;
  const isCurrent = (sender) => sender === frame;
  const drafts = createC1Drafts({
    dialogue,
    scope: surface,
    isLive: isCurrent,
    store: {
      read: async () =>
        savedDraft ? { status: 'found', input: savedDraft } : { status: 'missing' },
      save: async (input) => {
        savedDraft = structuredClone(input);
        return true;
      },
    },
  });
  const command = createC1Commands({
    dialogue,
    drafts,
    isCurrent,
    oauth: bindC1OAuth(
      runtime,
      getLiveSurface,
      () => trust,
      new AbortController().signal,
      dialogue,
    ),
    credentialAvailable: () => false,
  });
  const c1 = (name, value) => command(frame, name, value, true);
  const authorize = async (choice) => {
    provider.chooseAccount(choice);
    const ok = await c1('chatgpt-sign-in');
    const authorization = provider.getAuthorization();
    assert.ok(authorization, 'C1 opens the official OAuth flow');
    return { ok, ...authorization };
  };
  const first = {
    clientId: 'first-client',
    subject: 'first-sub',
    label: 'first@example.invalid',
  };
  const second = {
    clientId: 'second-client',
    subject: 'second-sub',
    label: 'second@example.invalid',
  };
  await c1('initialize-draft');
  const initial = await authorize(first);
  assert.equal(initial.requestedClient, 'dynamic_agent_client');
  assert.equal(initial.callbackStatus, 200);
  assert.equal(initial.ok, true);
  const hostId = initial.authorize.searchParams.get('ext_agent_host_id');
  assert.ok(hostId, 'initial authorization includes the installation ID');
  assert.equal((await c1('availability')).oauth.account, first.label);

  now += 90_000;
  const { preview: revoked } = await c1('preview', TEXT);
  assert.deepEqual(await c1('send', revoked.bindingId), { status: 'denied' });
  assert.deepEqual(provider.renewals, [
    { clientId: first.clientId, refreshToken: 'refresh-first-sub' },
  ]);
  const unavailable = await c1('availability');
  assert.equal(unavailable.oauth.account, undefined);
  assert.equal(unavailable.manualAvailable, true);

  const mismatch = await authorize({
    ...first,
    subject: 'different-sub-with-same-email',
  });
  assert.equal(mismatch.requestedClient, first.clientId);
  assert.equal(mismatch.callbackStatus, 200);
  assert.equal(mismatch.authorize.searchParams.get('ext_agent_host_id'), hostId);
  const accountAfterMismatch = (await c1('availability')).oauth.account;
  assert.deepEqual(await c1('send', revoked.bindingId), { status: 'denied' });

  const recovered = await authorize(first);
  assert.equal(
    recovered.ok,
    true,
    'the original subject can reauthorize its registration',
  );
  assert.equal(recovered.requestedClient, first.clientId);
  assert.equal((await c1('availability')).oauth.account, first.label);

  const { preview: stale } = await c1('preview', TEXT);
  assert.equal(stale.accountLabel, first.label);
  const switched = await authorize(second);
  assert.equal(switched.authorize.searchParams.get('ext_agent_host_id'), hostId);
  assert.deepEqual(await c1('send', stale.bindingId), { status: 'denied' });
  assert.equal(provider.posts.length, 0, 'old previews must never reach Responses');
  assert.equal((await c1('dialogue')).draft, TEXT);
  assert.deepEqual(savedDraft, { text: TEXT });

  assert.deepEqual(
    {
      switchRequestedClient: switched.requestedClient,
      switchActivatedNewRegistration: switched.ok,
      accountAfterSwitch: (await c1('availability')).oauth.account,
      reauthorizationAcceptedDifferentSubject: mismatch.ok,
      accountAfterMismatch,
    },
    {
      switchRequestedClient: 'dynamic_agent_client',
      switchActivatedNewRegistration: true,
      accountAfterSwitch: second.label,
      reauthorizationAcceptedDifferentSubject: false,
      accountAfterMismatch: undefined,
    },
  );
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
