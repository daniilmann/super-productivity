const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');

// TELOS_WORKTREE=/path/to/sp-telos node --test electron/assistant-exchange/measurement-package.test.cjs
// The ordinary Electron test suite also runs in checkouts without Telos.
assert.ok(
  process.env.TELOS_WORKTREE,
  'TELOS_WORKTREE must point to the Telos source checkout',
);
const telos = resolve(process.env.TELOS_WORKTREE);
require('ts-node').register({
  transpileOnly: true,
  preferTsExts: true,
  moduleTypes: { [resolve(telos, 'src/**/*.ts')]: 'cjs' },
});
const { createAssistantKrCoordinator } = require(
  resolve(telos, 'src/app/assistant-kr-proposals.ts'),
);
const { canonicalJson, decodeRecord } = require(resolve(telos, 'src/core/records.ts'));

const SCOPE = Object.freeze({
  profileId: 'owner-profile',
  generation: 7,
  lineId: 'owner-line',
});
const KR = 'kr:10000000-0000-4000-8000-000000000001';
const AT = Date.UTC(2026, 10, 18, 9, 7);
const KR_RECORD = {
  kind: 'kr',
  v: 2,
  ver: '10000000-0000-4000-8000-000000000011',
  at: AT,
  objectiveKey: 'objective:10000000-0000-4000-8000-000000000003',
  statement: 'Measure progress',
  baseline: '2',
  target: '4',
  dataSource: 'Owner journal',
  status: 'closed',
  outcome: 'achieved',
  closureReason: 'Owner checked the outcome',
  history: [],
};
const SNAPSHOT = { bytes: canonicalJson(KR_RECORD), wipeBytes: undefined };
const RECIPIENT = {
  providerId: 'synthetic-provider',
  model: 'synthetic-model',
  url: 'https://assistant.invalid/turns',
  method: 'POST',
};
const MODEL_TEXT = 'Transient model text with no journal purpose';
const INPUT = '🧪 Замер: 12.5; повтор: 18; контроль: 23';
const VALUES = [12.5, 18, 23];

class TestWindow extends EventEmitter {
  constructor(parent) {
    super();
    this.visible = false;
    this.destroyed = false;
    this.webContents = Object.assign(new EventEmitter(), {
      mainFrame: {},
      handlers: new Map(),
      isDestroyed: () => this.destroyed,
      setWindowOpenHandler() {},
    });
    this.webContents.ipc = {
      handle: (channel, handler) => this.webContents.handlers.set(channel, handler),
    };
    parent?.children.push(this);
    this.children = [];
  }

  async loadFile(path) {
    const { mainFrame } = this.webContents;
    mainFrame.url = pathToFileURL(path).href;
    this.webContents.emit('did-start-navigation', {
      url: mainFrame.url,
      isMainFrame: true,
      isSameDocument: false,
    });
    this.webContents.emit('did-frame-navigate', {}, mainFrame.url, 200, '', true);
  }

  isDestroyed() {
    return this.destroyed;
  }

  destroy() {
    this.destroyed = true;
    this.visible = false;
    this.emit('closed');
  }

  show() {
    this.visible = true;
  }
}

const loadWithElectron = (path, electron) => {
  const load = Module._load;
  Module._load = function (id, ...args) {
    return id === 'electron' ? electron : load.call(this, id, ...args);
  };
  try {
    delete require.cache[require.resolve(path)];
    return require(path);
  } finally {
    Module._load = load;
  }
};

const { createAssistantExchange } = loadWithElectron('./host.ts', {
  app: { isReady: () => true, commandLine: { hasSwitch: () => false } },
  BrowserWindow: class extends TestWindow {
    constructor({ parent }) {
      super(parent);
    }
  },
  powerMonitor: new EventEmitter(),
  session: {
    fromPartition: () => ({
      setPermissionCheckHandler() {},
      setPermissionRequestHandler() {},
      webRequest: { onBeforeRequest() {} },
    }),
  },
});

async function openC1(t) {
  const parent = new TestWindow();
  const lifetime = new AbortController();
  const ownerTurns = new Map();
  const journal = new Map();
  const posts = [];
  const attempts = [];
  const reads = [];
  const receipts = new Map();
  const state = { scope: SCOPE, snapshot: SNAPSHOT, loseAck: false };
  const krEntries = () => ({ [KR]: state.snapshot.bytes });
  const coordinator = createAssistantKrCoordinator({
    getVerifiedScope: () => state.scope,
    readOwnerTurn: async (turnId) => ownerTurns.get(turnId),
    readSnapshot: async () => ({ entries: krEntries() }),
    readJournal: async (lineId) => Object.fromEntries(journal.get(lineId) ?? []),
    appendJournal: async (lineId, { key, value }) => {
      const records = journal.get(lineId) ?? new Map();
      if (records.has(key)) return records.get(key) === value;
      records.set(key, value);
      journal.set(lineId, records);
      return true;
    },
    now: () => AT,
    newId: randomUUID,
  });
  const exchange = createAssistantExchange({
    getRecipient: () => RECIPIENT,
    readCredential: async () => 'synthetic',
    readSource: async (_, ref) =>
      ref === KR
        ? { kind: 'key-result', text: KR_RECORD.statement, parentRefs: [] }
        : undefined,
    post: async ({ recipient, body }) => {
      const delivery = Promise.withResolvers();
      posts.push({
        recipient,
        body: Buffer.from(body),
        delivery,
        krEntries: krEntries(),
      });
      return delivery.promise;
    },
    registerOffered: (offer) => coordinator.registerOffered(state.scope, offer),
    readMeasurementSnapshot: async () => {
      const current = structuredClone(state.snapshot);
      const gate = state.snapshotGate;
      if (gate) {
        gate.entered.resolve();
        await gate.release.promise;
      }
      return current;
    },
    applyMeasurement: async (request) => {
      attempts.push(structuredClone(request));
      const losesReply = state.loseAck && attempts.length === 2;
      const { scope, proposalId, approvedValue, attemptId } = request;
      // Use the real coordinator for the journal decision. No fixture checks
      // the C1 consent, preview revisions, sender or handoff fields.
      const token = await coordinator.prepareApproval(scope, proposalId, approvedValue);
      assert.ok(token);
      assert.equal(await coordinator.approve(scope, token), true);
      const receipt = { proposalId, attemptId, status: 'pending' };
      receipts.set(attemptId, receipt);
      if (losesReply) throw new Error('Synthetic loss of the handoff reply');
      return receipt;
    },
    readMeasurementAttempt: async (scope, attemptId) => {
      reads.push({ scope, attemptId });
      return receipts.get(attemptId);
    },
  });
  t.after(() => exchange.revoke());
  assert.equal(
    await exchange.open(
      parent,
      () => state.scope,
      { krRef: KR },
      {
        signal: lifetime.signal,
        onClosed() {},
      },
    ),
    true,
  );
  assert.equal(parent.children.length, 1);
  const [window] = parent.children;
  assert.equal(window.visible, true);

  const contents = window.webContents;
  const invoke = async (event, channel, ...args) => {
    const result = await contents.handlers.get(channel)?.(
      event,
      ...structuredClone(args),
    );
    return structuredClone(result);
  };
  const trusted = { sender: contents, senderFrame: contents.mainFrame };
  let event = trusted;
  const invokeFrom = (sender, senderFrame, run) => {
    event = { sender, senderFrame };
    try {
      return run();
    } finally {
      event = trusted;
    }
  };
  let c1;
  loadWithElectron('./preload.ts', {
    contextBridge: {
      exposeInMainWorld(name, api) {
        assert.equal(name, 'assistantExchange');
        c1 = api;
      },
    },
    ipcRenderer: {
      invoke: (channel, ...args) => invoke(event, channel, ...args),
    },
  });
  assert.equal((await c1.initializeDraft()).hasDialogue, true);
  return {
    c1,
    state,
    posts,
    ownerTurns,
    coordinator,
    journal,
    attempts,
    reads,
    window,
    parent,
    invokeFrom,
    lifetime,
  };
}

const makeResponse = (input, values) => ({
  observations: [{ text: MODEL_TEXT, sourceRef: KR }],
  assumptions: [],
  proposals: values.map((value) => {
    const start = input.indexOf(String(value));
    assert.notEqual(start, -1);
    return {
      kind: 'kr-measurement',
      krRef: KR,
      quoteRef: { start, end: start + String(value).length },
      value,
    };
  }),
});

async function deliver(f, input = INPUT, response = makeResponse(input, VALUES)) {
  const { c1, posts, ownerTurns } = f;
  const preview = (await c1.preview(input)).preview;
  assert.ok(preview?.bindingId);
  const index = posts.length;
  assert.deepEqual(await c1.send(preview.bindingId), { status: 'pending' });
  assert.equal(posts.length, index + 1);
  const { delivery, body, recipient, krEntries } = posts[index];
  assert.deepEqual(recipient, RECIPIENT);
  assert.deepEqual(body, Buffer.from(preview.body, 'utf8'));
  const sent = JSON.parse(body);
  assert.equal(sent.input, input);
  assert.deepEqual(sent.context, [{ ref: KR, text: KR_RECORD.statement }]);
  ownerTurns.set(preview.bindingId, { scope: SCOPE, text: sent.input, krEntries });
  delivery.resolve({ status: 200, body: Buffer.from(JSON.stringify(response)) });
  for (let i = 0; i < 200; i++) {
    const result = await c1.status(preview.bindingId);
    if (result.status !== 'pending') return { turnId: preview.bindingId, result };
    await delay(5);
  }
  assert.fail('C1 did not settle the synthetic response');
}

async function measurementRows(f) {
  const { measurements } = await f.c1.dialogue();
  assert.ok(Array.isArray(measurements), 'Missing AssistantDialogueView.measurements');
  return measurements;
}

async function previewPackage(f, rows) {
  assert.equal(
    typeof f.c1.previewMeasurements,
    'function',
    'Missing AssistantC1Api.previewMeasurements',
  );
  assert.equal(
    typeof f.c1.applyMeasurements,
    'function',
    'Missing AssistantC1Api.applyMeasurements',
  );
  const preview = await f.c1.previewMeasurements(
    rows.map(({ proposalId, approvedValue }) => ({ proposalId, approvedValue })),
  );
  assert.equal(typeof preview?.bindingId, 'string');
  assert.notEqual(preview.bindingId, '');
  assert.deepEqual(preview, { bindingId: preview.bindingId, rows });
  return preview;
}

const choice = ({ proposalId, value }, approvedValue = String(value)) => ({
  proposalId,
  krRef: KR,
  approvedValue,
});

const assertHandoff = (f, rows) => {
  assert.equal(f.attempts.length, rows.length);
  const ids = f.attempts.map(({ attemptId }) => attemptId);
  assert.ok(ids.every((id) => typeof id === 'string' && id.length > 0));
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(
    f.attempts,
    rows.map((row, i) => ({
      ...row,
      attemptId: ids[i],
      scope: SCOPE,
      snapshot: SNAPSHOT,
    })),
  );
  return ids;
};

test('one C1 consent hands off two checked measurements in preview order and links both to the closed journal', async (t) => {
  const f = await openC1(t);
  const response = makeResponse(INPUT, VALUES);
  const { turnId, result } = await deliver(f, INPUT, response);
  assert.deepEqual(result, { status: 'sent' });
  const history = await f.coordinator.readHistory(SCOPE);
  assert.equal(history.length, 3);
  assert.equal(new Set(history.map(({ proposalId }) => proposalId)).size, 3);
  assert.ok(
    history.every(({ offered, decision }) => offered.turnId === turnId && !decision),
  );
  const rows = await measurementRows(f);
  assert.deepEqual(
    rows,
    response.proposals.map(({ value, quoteRef }) => ({
      proposalId: history.find(({ offered }) => offered.value === value).proposalId,
      turnId,
      krRef: KR,
      quoteRef,
      value,
    })),
  );

  const [first, second, excluded] = rows;
  const selected = [choice(first, '13.25'), choice(second)];
  const preview = await previewPackage(f, selected);
  assert.deepEqual(f.attempts, []);
  assert.deepEqual(await f.c1.send(turnId), { status: 'sent' });
  assert.deepEqual(await f.coordinator.readHistory(SCOPE), history);
  assert.deepEqual(f.attempts, []);

  const resultRows = await f.c1.applyMeasurements(preview);
  const ids = assertHandoff(f, selected);
  assert.deepEqual(
    resultRows,
    selected.map(({ proposalId }, i) => ({
      proposalId,
      attemptId: ids[i],
      status: 'pending',
    })),
  );
  assert.equal(f.posts.length, 1);
  assert.equal(f.window.visible, true);
  assert.ok(
    (await measurementRows(f)).some(
      ({ proposalId }) => proposalId === excluded.proposalId,
    ),
  );

  f.window.destroy();
  assert.equal(await f.c1.dialogue(), undefined);
  const closed = await f.coordinator.readHistory(SCOPE);
  const closedById = new Map(closed.map((entry) => [entry.proposalId, entry]));
  assert.deepEqual(
    closed.map(({ proposalId, offered }) => ({ proposalId, offered })),
    history,
  );
  for (const { proposalId, approvedValue } of selected) {
    const { offered, decision } = closedById.get(proposalId);
    assert.deepEqual(
      {
        proposalId: decision.proposalId,
        offeredVer: decision.offeredVer,
        value: decision.approvedValue,
      },
      { proposalId, offeredVer: offered.ver, value: approvedValue },
    );
  }
  assert.equal(closedById.get(first.proposalId).offered.value, 12.5);
  assert.equal(closedById.get(second.proposalId).offered.value, 18);
  assert.equal(closedById.get(excluded.proposalId).decision, undefined);
  const durable = [...f.journal.get(SCOPE.lineId).values()].join('\n');
  assert.equal(durable.includes(MODEL_TEXT), false);
  assert.equal(durable.includes(INPUT), false);
});

test('preview rejects stale revisions, altered rows and a changed snapshot before handoff', async (t) => {
  const f = await openC1(t);
  assert.deepEqual((await deliver(f)).result, { status: 'sent' });
  const [a, b, excluded] = (await measurementRows(f)).map((row) => choice(row));
  const selected = [a, b];
  for (const choices of [
    [
      { proposalId: a.proposalId, approvedValue: '12.5' },
      { proposalId: a.proposalId, approvedValue: '13' },
    ],
    [{ proposalId: randomUUID(), approvedValue: '12.5' }],
  ]) {
    assert.equal(await f.c1.previewMeasurements(choices), undefined);
  }
  const old = await previewPackage(f, selected);
  await previewPackage(f, [{ ...a, approvedValue: '13' }, b]);
  assert.equal(await f.c1.applyMeasurements(old), undefined);

  for (const rows of [
    [{ ...a, approvedValue: '12.50' }, b],
    [b, a],
    [a],
    [a, excluded],
    [{ ...a, krRef: `kr:${randomUUID()}` }, b],
    [{ ...a, proposalId: randomUUID() }, b],
    [{ ...a, snapshot: SNAPSHOT }, b],
  ]) {
    const preview = await previewPackage(f, selected);
    assert.equal(await f.c1.applyMeasurements({ ...preview, rows }), undefined);
    assert.deepEqual(f.attempts, []);
  }

  for (const change of [{ ver: randomUUID() }, { closureReason: 'Changed evidence' }]) {
    const preview = await previewPackage(f, selected);
    f.state.snapshot = { ...SNAPSHOT, bytes: canonicalJson({ ...KR_RECORD, ...change }) };
    assert.equal(await f.c1.applyMeasurements(preview), undefined);
    assert.deepEqual(f.attempts, []);
    f.state.snapshot = SNAPSHOT;
  }
  assert.ok((await f.coordinator.readHistory(SCOPE)).every(({ decision }) => !decision));
  assert.equal(f.posts.length, 1);
});

test('C1 denies foreign senders, revocation and each changed scope before calling the port', async (t) => {
  const f = await openC1(t);
  assert.deepEqual((await deliver(f)).result, { status: 'sent' });
  const [first] = await measurementRows(f);
  const preview = await previewPackage(f, [choice(first)]);
  const contents = f.window.webContents;
  for (const [sender, frame] of [
    [f.parent.webContents, contents.mainFrame],
    [contents, { ...contents.mainFrame }],
  ]) {
    assert.equal(
      await f.invokeFrom(sender, frame, () => f.c1.applyMeasurements(preview)),
      undefined,
    );
  }
  assert.deepEqual(f.attempts, []);

  for (const next of [
    { ...SCOPE, generation: SCOPE.generation + 1 },
    { ...SCOPE, profileId: 'other-profile' },
    { ...SCOPE, lineId: 'other-line' },
  ]) {
    const changed = await openC1(t);
    assert.deepEqual((await deliver(changed)).result, { status: 'sent' });
    const [row] = await measurementRows(changed);
    const live = await previewPackage(changed, [choice(row)]);
    changed.state.scope = next;
    assert.equal(changed.window.visible, true);
    assert.equal(await changed.c1.applyMeasurements(live), undefined);
    changed.state.scope = SCOPE;
    assert.equal(await changed.c1.applyMeasurements(live), undefined);
    assert.deepEqual(changed.attempts, []);
  }

  const gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  f.state.snapshotGate = gate;
  const applying = f.c1.applyMeasurements(preview);
  try {
    const reading = await Promise.race([
      gate.entered.promise.then(() => true),
      applying.then(() => false),
    ]);
    assert.equal(reading, true, 'apply must recheck the bound snapshot before handoff');
    assert.deepEqual(f.attempts, []);
    f.lifetime.abort();
  } finally {
    gate.release.resolve();
  }
  assert.equal(await applying, undefined);
  assert.equal(await f.c1.applyMeasurements(preview), undefined);
  assert.deepEqual(f.attempts, []);
});

async function invokeOrdinaryPluginApi(boundMethods, method, ...args) {
  // The actual iframe dispatcher imports browser-detection constants.
  globalThis.window = {};
  let handlePluginMessage;
  try {
    ({
      handlePluginMessage,
    } = require('../../src/app/plugins/util/plugin-iframe.util.ts'));
  } finally {
    delete globalThis.window;
  }
  const { PluginIframeMessageType } = require('@super-productivity/plugin-api');
  const bridge = { bridgeToken: 'plugin-test-bridge', bridgeGeneration: 1 };
  let reply;
  await handlePluginMessage(
    {
      source: {
        postMessage: (message) => {
          reply = message;
        },
      },
      data: {
        ...bridge,
        type: PluginIframeMessageType.API_CALL,
        callId: 1,
        method,
        args,
      },
    },
    { ...bridge, pluginId: 'ordinary-plugin', boundMethods },
  );
  return reply;
}

test('two verified turns share the list and an unknown handoff is read by its original ID', async (t) => {
  const f = await openC1(t);
  const first = await deliver(f, INPUT, makeResponse(INPUT, [12.5]));
  const input = 'Второй замер: 31';
  const second = await deliver(f, input, makeResponse(input, [31]));
  assert.deepEqual(
    [first.result, second.result],
    [{ status: 'sent' }, { status: 'sent' }],
  );
  const rows = await measurementRows(f);
  assert.deepEqual(
    rows.map(({ turnId, value }) => ({ turnId, value })),
    [
      { turnId: first.turnId, value: 12.5 },
      { turnId: second.turnId, value: 31 },
    ],
  );
  assert.equal(new Set(rows.map(({ proposalId }) => proposalId)).size, 2);
  const selected = rows.toReversed().map((row) => choice(row));
  const preview = await previewPackage(f, selected);
  const bypass = await invokeOrdinaryPluginApi(
    { applyMeasurements: (shown) => f.c1.applyMeasurements(shown) },
    'applyMeasurements',
    preview,
  );
  assert.match(bypass?.error, /Unknown API method: applyMeasurements/);
  assert.deepEqual(f.attempts, []);

  f.state.loseAck = true;
  const unknown = await f.c1.applyMeasurements(preview);
  const ids = assertHandoff(f, selected);
  assert.deepEqual(
    unknown,
    selected.map(({ proposalId }, i) => ({
      proposalId,
      attemptId: ids[i],
      status: i === 0 ? 'pending' : 'unknown',
    })),
  );
  assert.equal(
    typeof f.c1.measurementStatus,
    'function',
    'Missing AssistantC1Api.measurementStatus',
  );
  assert.equal(await f.c1.measurementStatus(randomUUID()), undefined);
  assert.deepEqual(f.reads, []);
  const manualId = randomUUID();
  const manualKey = `kr-value:${manualId}`;
  const manual = canonicalJson({
    kind: 'kr-value',
    v: 2,
    ver: manualId,
    at: AT,
    krKey: KR,
    value: '34',
  });
  const manualWrites = new Map();
  const manualReply = await invokeOrdinaryPluginApi(
    {
      persistDataSynced: async (bytes, key) => {
        manualWrites.set(key, bytes);
      },
    },
    'persistDataSynced',
    manual,
    manualKey,
  );
  assert.equal(manualReply.type, 'PLUGIN_API_RESPONSE');
  assert.equal(manualWrites.get(manualKey), manual);
  assert.equal(decodeRecord(manualKey, manualWrites.get(manualKey)).ok, true);
  assertHandoff(f, selected);

  for (const [i, id] of ids.entries()) {
    assert.deepEqual(await f.c1.measurementStatus(id), {
      proposalId: selected[i].proposalId,
      attemptId: id,
      status: 'pending',
    });
  }
  assert.deepEqual(
    f.reads,
    ids.map((attemptId) => ({ scope: SCOPE, attemptId })),
  );
  const replay = await f.c1.applyMeasurements(preview);
  assert.deepEqual(
    replay.map(({ attemptId }) => attemptId),
    ids,
  );
  assertHandoff(f, selected);
  assert.ok(f.reads.every(({ attemptId }) => ids.includes(attemptId)));
  assert.equal(
    await f.c1.applyMeasurements({
      ...preview,
      rows: [{ ...selected[0], approvedValue: '32' }, selected[1]],
    }),
    undefined,
  );
  assertHandoff(f, selected);

  const canceled = (await f.c1.preview('Следующее измерение: 33')).preview;
  assert.ok(canceled);
  await f.c1.cancel();
  assert.deepEqual(await f.c1.send(canceled.bindingId), { status: 'denied' });
  assert.equal(f.posts.length, 2);
  assertHandoff(f, selected);
  const readCount = f.reads.length;
  f.state.scope = { ...SCOPE, generation: SCOPE.generation + 1 };
  assert.equal(await f.c1.measurementStatus(ids[1]), undefined);
  assert.equal(f.reads.length, readCount);
});
