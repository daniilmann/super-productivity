import { Injector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { WeeklyIntentRequest } from '@super-productivity/plugin-api';
import type {
  JournalCaptureRequestV1,
  JournalDraftConnectionV1,
  JournalDraftOperationV1,
  JournalDraftSettlementV1,
  JournalProfileBindingV1,
  JournalViewApiV1,
} from '../../../packages/plugin-api/src/journal-profile';
import { WEB_JOURNAL_PROFILE } from '../imex/sync/web-journal-profile';
import { uuidv7 } from '../util/uuid-v7';
import { JournalPluginRuntime } from './journal-plugin-runtime';
import { JOURNAL_PLUGIN_ID } from './journal-profile-value';
import { PluginUserPersistenceService } from './plugin-user-persistence.service';
import { sha256 } from './save-confirmation/receipt-store';
import { bootJournalEditor, latch } from './testing/journal-editor.fixtures.fork.spec';
import { composeId } from './util/plugin-persistence-key.util';
import { createForkTaskMethods } from './weekly-task-port';

const ready = async (api: JournalViewApiV1): Promise<JournalProfileBindingV1> => {
  const capability = await api.getJournalProfileCapability();
  expect(capability.version).toBe(1);
  if (capability.state !== 'ready') {
    throw new Error('Expected the installed editor to have a ready V1 capability');
  }
  return capability.binding;
};

const captureRequest = (text: string): JournalCaptureRequestV1 => {
  const ver = uuidv7();
  const at = Date.UTC(2026, 11, 1);
  return {
    requestId: uuidv7(),
    key: 'journal-entry:' + uuidv7(),
    ver,
    base: 'absent',
    expectedWipe: 'absent',
    value: JSON.stringify({ at, createdAt: at, kind: 'journal-entry', text, v: 2, ver }),
    forceSync: false,
  };
};

describe('JournalPluginRuntime through the installed editor', () => {
  it('keeps journal and weekly messages in their own registered handlers', async () => {
    const editor = await bootJournalEditor({
      executor: `
        const journalCalls = [];
        const weeklyCalls = [];
        PluginAPI.onMessage((message, context) => {
          if (message.cmd === 'read-calls') return { journalCalls, weeklyCalls };
          journalCalls.push(message.cmd);
          return context?.journalBinding
            ? PluginAPI.validateJournalProfileBinding(context.journalBinding)
            : false;
        });
        PluginAPI.onWeeklyMessage?.((message, context) => {
          weeklyCalls.push(message.cmd);
          return {
            current: context?.isCurrent(),
            canRun: typeof context?.runWeeklyIntent === 'function',
          };
        });
      `,
    });
    const view = await editor.open();
    try {
      expect(await view.send(uuidv7(), { cmd: 'journal' }, true)).toBeTrue();
      const request: WeeklyIntentRequest = {
        mode: 'reconcile',
        intent: {
          version: 1,
          kind: 'close',
          requestId: uuidv7(),
          taskId: 't1',
          expectedToken: 'current',
        },
      };
      const bindContext = createForkTaskMethods(
        TestBed.inject(Injector),
        JOURNAL_PLUGIN_ID,
      ).bindWeeklyTaskMessage(request, () => true);
      expect(
        await editor.runner.sendMessageToPlugin(
          JOURNAL_PLUGIN_ID,
          { cmd: 'weeklyTaskIntent', ...request },
          bindContext,
        ),
      ).toEqual({ current: true, canRun: true });
      expect(await view.send(uuidv7(), { cmd: 'read-calls' }, false)).toEqual({
        journalCalls: ['journal'],
        weeklyCalls: ['weeklyTaskIntent'],
      });
    } finally {
      view.close();
    }
  });

  it('checks the receipt binding synchronously in the registered editor document', async () => {
    const editor = await bootJournalEditor();
    const profile = TestBed.inject(WEB_JOURNAL_PROFILE);
    const original = await editor.open();
    let checkReceipt: JournalViewApiV1['isJournalReceiptBindingCurrent'];
    let binding: JournalProfileBindingV1;
    try {
      const originalBinding = await ready(original.api);
      expect(original.api.isJournalReceiptBindingCurrent(originalBinding)).toBe(true);

      const current = await original.reload();
      binding = await ready(current.api);
      checkReceipt = (candidate) => current.api.isJournalReceiptBindingCurrent(candidate);
      expect(original.api.isJournalReceiptBindingCurrent(originalBinding)).toBe(false);
      expect(checkReceipt(originalBinding)).toBe(false);
      expect(checkReceipt(binding)).toBe(true);

      Object.assign(profile, { captureGeneration: 'next-journal-test-generation' });
      expect(checkReceipt(binding)).toBe(false);
      binding = await ready(current.api);
      expect(checkReceipt(binding)).toBe(true);

      Object.assign(profile, {
        captureGeneration: undefined,
        pausedDraftGeneration: 'paused-journal-test-generation',
      });
      expect(checkReceipt(binding)).toBe(false);
      const pausedBinding = await ready(current.api);
      expect(checkReceipt(pausedBinding)).toBe(false);

      Object.assign(profile, { captureGeneration: 'resumed-journal-test-generation' });
      binding = await ready(current.api);
      expect(checkReceipt(binding)).toBe(true);
      Object.assign(profile, {
        captureGeneration: undefined,
        pausedDraftGeneration: undefined,
        isReplacingState: true,
      });
      expect(checkReceipt(binding)).toBe(false);

      Object.assign(profile, {
        captureGeneration: 'replaced-journal-test-generation',
        isReplacingState: false,
      });
      binding = await ready(current.api);
      expect(checkReceipt(binding)).toBe(true);
    } finally {
      original.close();
    }
    expect(checkReceipt(binding)).toBe(false);
  });

  it('passes a marked message to the executor and reads its capture and receipt in each opened form', async () => {
    expect(JournalPluginRuntime).toBeDefined();
    const editor = await bootJournalEditor();
    const capture = async (
      view: Awaited<ReturnType<typeof editor.open>>,
      text: string,
    ): Promise<void> => {
      const binding = await ready(view.api);
      const request = captureRequest(text);
      const { requestId, key, ver } = request;
      const address = { requestId, key, ver };
      const outcome = { state: 'committed', transferred: 1 } as const;

      expect(
        await view.send(
          requestId,
          {
            cmd: 'apply',
            requestId,
            expectedWipe: request.expectedWipe,
            plan: {
              v: 2,
              origin: 'manual',
              writes: [{ key, base: request.base, value: request.value }],
            },
          },
          true,
        ),
      ).toEqual(outcome);
      expect(await view.api.getJournalCaptureState(binding, address)).toEqual({
        address,
        capture: outcome,
        current: { state: 'value', value: request.value, ver },
      });
      expect((await view.api.getJournalSaveReceipt(binding, address)).receipt).toEqual({
        state: 'unknown',
      });
      await editor.acknowledge([key]);
      expect(await view.api.getJournalSaveReceipt(binding, address)).toEqual({
        address,
        sync: 'ok',
        receipt: {
          state: 'saved',
          savedAt: jasmine.any(Number),
          valueSha256: await sha256(new TextEncoder().encode(request.value)),
        },
      });
    };

    const original = await editor.open();
    try {
      await capture(original, 'Запись из первой формы');
    } finally {
      original.close();
    }

    const reopened = await editor.open();
    try {
      expect(reopened.document).not.toBe(original.document);
      await capture(reopened, 'Запись после повторного открытия');
    } finally {
      reopened.close();
    }
  });

  it('shows only the current reply after reloading the editor during an ordinary request', async () => {
    const editor = await bootJournalEditor();
    const receiving = spyOn(editor.runner, 'sendMessageToPlugin').and.callThrough();
    const started = [latch<boolean>(), latch<boolean>()];
    const results = [latch<string>(), latch<string>()];
    const persistence = TestBed.inject(PluginUserPersistenceService);
    const read = persistence.loadPluginUserData.bind(persistence);
    let form = 0;
    spyOn(persistence, 'loadPluginUserData').and.callFake((id) => {
      if (id !== composeId(JOURNAL_PLUGIN_ID, 'editor-preview')) return read(id);
      const index = form++;
      started[index].resolve(true);
      return results[index].promise;
    });

    const original = await editor.open();
    try {
      await ready(original.api);
      // The first message number is local to each form.
      const firstMessage = 'editor-message-1';
      void original
        .send(firstMessage, { cmd: 'compatibility' }, true)
        .catch(() => undefined);
      await started[0].promise;
      const reopened = await original.reload();
      expect(reopened.document).not.toBe(original.document);
      await ready(reopened.api);
      expect(reopened.output()).toBe('');
      const currentReply = reopened.send(firstMessage, { cmd: 'compatibility' }, true);
      await started[1].promise;

      results[0].resolve('Старое значение');
      await receiving.calls.first().returnValue;
      results[1].resolve('Текущее значение');

      expect(await currentReply).toBe('Текущее значение');
      expect(reopened.output()).toBe(JSON.stringify('Текущее значение'));
    } finally {
      original.close();
    }
  });
});

interface DraftConnection {
  api: JournalViewApiV1;
  binding: JournalProfileBindingV1;
  connection: JournalDraftConnectionV1;
}

interface DraftGrant {
  begin(): { store: IDBObjectStore; complete: Promise<void> };
  report(): Promise<JournalDraftSettlementV1>;
}

const openDraft = async (api: JournalViewApiV1): Promise<DraftConnection> => {
  const binding = await ready(api);
  const connection = await api.openJournalDraftConnection(binding);
  if (!connection) throw new Error('Expected the editor to open its draft store');
  return { api, binding, connection };
};

const beginDraft = async (
  { api, binding, connection }: DraftConnection,
  operation: JournalDraftOperationV1,
  mode: IDBTransactionMode,
): Promise<DraftGrant> => {
  const grant = await api.reserveJournalDraftGrant(binding, connection, operation);
  if (!grant) throw new Error('Expected a draft grant for ' + operation.kind);
  return {
    begin: () => {
      const transaction = api.consumeJournalDraftGrant(binding, grant);
      if (!(transaction instanceof IDBTransaction)) {
        throw new Error('The editor must receive an IDBTransaction synchronously');
      }
      expect(transaction.mode).toBe(mode);
      expect(transaction.db.name).toBe('sp-telos-drafts');
      expect(transaction.db.version).toBe(1);
      expect(Array.from(transaction.objectStoreNames)).toEqual(['drafts']);
      const complete = new Promise<void>((resolve, reject) => {
        transaction.addEventListener(
          'complete',
          () => {
            resolve();
          },
          { once: true },
        );
        transaction.addEventListener(
          'abort',
          () => {
            reject(transaction.error ?? new Error('Draft transaction aborted'));
          },
          { once: true },
        );
      });
      return { store: transaction.objectStore('drafts'), complete };
    },
    report: () => api.reportJournalDraftGrant(binding, grant, 'complete'),
  };
};

describe('editor draft connection and grant', () => {
  it('reads, claims and removes weekly drafts for accepted task IDs', async () => {
    const editor = await bootJournalEditor();
    const view = await editor.open();
    try {
      const source = await openDraft(view.api);
      for (const id of ['legacy-task_1', uuidv7(), 'x'.repeat(256)]) {
        const key = `weekly:${id}`;
        const read = await beginDraft(source, { kind: 'read', key }, 'readonly');
        const before = read.begin();
        const missing = before.store.get(key);
        await before.complete;
        expect(missing.result).toBeUndefined();
        expect(await read.report()).toBe('settled');

        const claim = await beginDraft(source, { kind: 'claim', key }, 'readwrite');
        const write = claim.begin();
        write.store.put({ fields: { text: 'Weekly draft' } }, key);
        await write.complete;
        expect(await claim.report()).toBe('settled');

        const reread = await beginDraft(source, { kind: 'read', key }, 'readonly');
        const saved = reread.begin();
        const value = saved.store.get(key);
        await saved.complete;
        expect(value.result).toEqual({ fields: { text: 'Weekly draft' } });
        expect(await reread.report()).toBe('settled');

        const remove = await beginDraft(source, { kind: 'remove', key }, 'readwrite');
        const deletion = remove.begin();
        deletion.store.delete(key);
        await deletion.complete;
        expect(await remove.report()).toBe('settled');
        const finalRead = await beginDraft(source, { kind: 'read', key }, 'readonly');
        const finalTx = finalRead.begin();
        const removed = finalTx.store.get(key);
        await finalTx.complete;
        expect(removed.result).toBeUndefined();
        expect(await finalRead.report()).toBe('settled');
      }
    } finally {
      view.close();
    }
  });

  it('keeps weekly draft grants bound to the current editor and valid keys', async () => {
    const editor = await bootJournalEditor();
    const view = await editor.open();
    try {
      const source = await openDraft(view.api);
      for (const key of [
        'weekly:',
        'weekly:   ',
        `weekly:${'x'.repeat(257)}`,
        'week:legacy',
        'weekly-other:legacy',
        'task-meta:legacy',
      ]) {
        expect(
          await source.api.reserveJournalDraftGrant(source.binding, source.connection, {
            kind: 'read',
            key,
          }),
        ).toBeNull();
      }
      const key = 'weekly:legacy-task';
      expect(
        await source.api.reserveJournalDraftGrant(
          source.binding,
          'wrong-token' as JournalDraftConnectionV1,
          { kind: 'read', key },
        ),
      ).toBeNull();
      const reopened = await view.reload();
      const current = await openDraft(reopened.api);
      expect(
        await current.api.reserveJournalDraftGrant(source.binding, source.connection, {
          kind: 'read',
          key,
        }),
      ).toBeNull();
      expect(
        await current.api.reserveJournalDraftGrant(current.binding, source.connection, {
          kind: 'read',
          key,
        }),
      ).toBeNull();
      Object.assign(TestBed.inject(WEB_JOURNAL_PROFILE), {
        captureGeneration: 'different-generation',
      });
      expect(
        await current.api.reserveJournalDraftGrant(current.binding, current.connection, {
          kind: 'read',
          key,
        }),
      ).toBeNull();
    } finally {
      view.close();
    }
  });

  it('completes a started write across close and reads the saved draft in a new form', async () => {
    const editor = await bootJournalEditor();
    const key = 'journal-entry:' + uuidv7();
    const draft = {
      at: Date.UTC(2026, 11, 1),
      baseVer: 'absent',
      intentId: uuidv7(),
      expectedWipe: 'absent',
      fields: { text: 'Черновик' },
    };
    const original = await editor.open();
    let complete: Promise<void>;
    try {
      const source = await openDraft(original.api);
      const snapshot = await beginDraft(source, { kind: 'wipe-snapshot' }, 'readonly');
      const readWipe = snapshot.begin();
      const marker: IDBRequest<unknown> = readWipe.store.get('meta:last-handled-wipe');
      await readWipe.complete;
      expect(marker.result).toBeUndefined();
      expect(await snapshot.report()).toBe('settled');

      const write = await beginDraft(source, { kind: 'write', key }, 'readwrite');
      const initial = write.begin();
      initial.store.put({ ...draft, fields: { text: 'Первый вариант' } }, key);
      await initial.complete;
      expect(await write.report()).toBe('settled');

      const update = await beginDraft(source, { kind: 'write', key }, 'readwrite');
      const transaction = update.begin();
      transaction.store.put(draft, key);
      complete = transaction.complete;
    } finally {
      original.close();
    }
    await complete;

    const reopened = await editor.open();
    try {
      expect(reopened.document).not.toBe(original.document);
      const read = await beginDraft(
        await openDraft(reopened.api),
        { kind: 'read', key },
        'readonly',
      );
      const transaction = read.begin();
      const stored: IDBRequest<unknown> = transaction.store.get(key);
      await transaction.complete;
      expect(stored.result).toEqual(draft);
      expect(await read.report()).toBe('settled');
    } finally {
      reopened.close();
    }
  });
});
