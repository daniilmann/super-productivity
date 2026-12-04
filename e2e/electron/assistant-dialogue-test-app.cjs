// Standalone test composition root. The C1 window and its IPC belong to the fork.
const assert = require('node:assert/strict');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, session } = require('electron');
const { createAssistantExchange } = require('../../electron/assistant-exchange/host');
const { createTestPorts } = require('./assistant-exchange-test-ports.cjs');
const { createMeasurementTestPorts } = require('./assistant-measurement-test-ports.cjs');

const transcript = process.env.SP_ASSISTANT_EXCHANGE_E2E_TRANSCRIPT;
assert.ok(transcript, 'Launch through assistant-dialogue.fork.spec.ts');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile, 'A separate user-data-dir is required');
assert.equal(transcript, join(profile, 'transport.jsonl'));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setPath('logs', profile);
app.setPath('crashDumps', profile);

const telos = process.env.TELOS_WORKTREE;
const measurements = telos ? createMeasurementTestPorts(telos) : undefined;
const krRef = measurements?.krRef ?? 'selected-kr';
const scope = measurements?.scope ?? {
  profileId: 'synthetic-assistant-dialogue',
  generation: 1,
};
const testPorts = createTestPorts(transcript);
const deliveries = [];
const calls = [];
const offered = [];
const confirmations = [];
let lastMeasurementPreview;
let loseNextAck = false;
let loseNextMeasurementAck = false;

const exchange = createAssistantExchange({
  ...testPorts,
  // The baseline broker requires this adapter input. The dialogue owns its
  // own serializer, including the verified source and earlier turns.
  serializeTurn: (input) => JSON.stringify({ input }),
  post: async (request, credential) => {
    const delivery = Promise.withResolvers();
    deliveries.push(delivery);
    await testPorts.post(request, credential);
    if (measurements) {
      const send = calls.findLast(({ command }) => command === 'send');
      assert.ok(send, 'The fixture records only turns sent through C1 IPC');
      measurements.rememberTurn(send.id, request.body);
    }
    return delivery.promise;
  },
  turnTimeoutMs: 8_000,
  readSource: async (currentScope, ref) =>
    currentScope.profileId === scope.profileId &&
    currentScope.generation === scope.generation &&
    ref === krRef
      ? {
          kind: 'key-result',
          text: measurements?.source ?? 'Удержание участников',
          parentRefs: [],
        }
      : undefined,
  registerOffered: async (offer) => {
    offered.push(structuredClone(offer));
  },
  ...measurements?.ports,
});

// Observe real C1 IPC and optionally drop an acknowledgement after Main handled it.
app.on('web-contents-created', (_event, contents) => {
  const handle = contents.ipc.handle.bind(contents.ipc);
  contents.ipc.handle = (channel, handler) => {
    if (channel !== 'assistant-exchange:c1') {
      handle(channel, handler);
      return;
    }
    handle(channel, async (event, command, value, ...extra) => {
      const tracked =
        (command === 'send' || command === 'status') && typeof value === 'string';
      if (tracked) calls.push({ command, id: value });
      if (command === 'apply-measurements') confirmations.push(value);
      const result = await handler(event, command, value, ...extra);
      if (command === 'send' && loseNextAck && result?.status === 'pending') {
        loseNextAck = false;
        calls.push({ command: 'ack-lost', id: value });
        throw new Error('Synthetic loss of the C1 send acknowledgement');
      }
      if (command === 'preview-measurements' && result) lastMeasurementPreview = result;
      if (command === 'apply-measurements' && loseNextMeasurementAck && result?.length) {
        loseNextMeasurementAck = false;
        throw new Error('Synthetic loss of the C1 measurement acknowledgement');
      }
      return result;
    });
  };
});

globalThis.assistantDialogueTest = {
  loseNextAck: () => {
    loseNextAck = true;
  },
  loseNextMeasurementAck: () => {
    loseNextMeasurementAck = true;
  },
  inspect: () => ({ calls, offered }),
  inspectMeasurements: () => {
    assert.ok(measurements);
    return { ...measurements.inspect(), lastMeasurementPreview, confirmations };
  },
  changeMeasurementSnapshot: () => {
    assert.ok(measurements);
    measurements.changeSnapshot();
  },
  deliver: async (index, status, body) => {
    const delivery = deliveries[index];
    assert.ok(delivery, `No synthetic POST at index ${index}`);
    delivery.resolve({ status, body: Buffer.from(JSON.stringify(body), 'utf8') });
    await nextTurn();
  },
};

const start = async () => {
  assert.equal(app.commandLine.hasSwitch('no-sandbox'), false);
  await app.whenReady();
  const preload = join(profile, 'test-parent-preload.cjs');
  const html = join(profile, 'test-parent.html');
  const parentUrl = pathToFileURL(html).href;
  session.defaultSession.webRequest.onBeforeRequest(({ url }, respond) => {
    respond({ cancel: url !== parentUrl });
  });
  writeFileSync(
    preload,
    `const { contextBridge, ipcRenderer } = require('electron');
     contextBridge.exposeInMainWorld('openTestC1', () =>
       ipcRenderer.invoke('assistant-dialogue-test:open'));`,
  );
  // A local manual-screen probe with a separate store. The existing UI
  // action remains usable while C1 is kept open and its provider is stalled.
  writeFileSync(
    html,
    `<!doctype html><html lang="ru"><meta charset="utf-8"><title>Ручная работа</title>
     <button id="open" data-testid="assistant-exchange-open">Открыть ассистента</button>
     <form id="manual">
       <label for="value">Ручное измерение</label>
       <input id="value" type="number" required>
       <button type="submit">Внести вручную</button>
       <output id="saved"></output>
     </form>
     <script>
       document.getElementById('open').onclick = () => window.openTestC1();
       const saved = document.getElementById('saved');
       saved.value = localStorage.getItem('manual-measurement') ?? '';
       document.getElementById('manual').onsubmit = (event) => {
         event.preventDefault();
         localStorage.setItem('manual-measurement', document.getElementById('value').value);
         saved.value = localStorage.getItem('manual-measurement');
       };
     </script></html>`,
  );
  const parent = new BrowserWindow({
    webPreferences: { preload, sandbox: true, contextIsolation: true },
  });
  parent.webContents.ipc.handle('assistant-dialogue-test:open', (event) =>
    event.senderFrame === parent.webContents.mainFrame
      ? exchange.open(parent, () => scope, { krRef })
      : false,
  );
  await parent.loadFile(html);
};

void start().catch((error) => {
  console.error(error);
  app.exit(1);
});
