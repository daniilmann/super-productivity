import { Injector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type {
  JournalMessageHandlerV1,
  PluginAPI,
  WeeklyIntentRequest,
  WeeklyMessageHandler,
} from '@super-productivity/plugin-api';
import { uuidv7 } from '../util/uuid-v7';
import { JOURNAL_PLUGIN_ID } from './journal-profile-value';
import { bootJournalEditor } from './testing/journal-editor.fixtures.fork.spec';
import { createForkTaskMethods } from './weekly-task-port';

// Compiled against the package entry point as a plugin consumer.
export const registerMessageHandlers = (
  api: PluginAPI,
  journalHandler: JournalMessageHandlerV1,
  weeklyHandler: WeeklyMessageHandler,
): void => {
  api.onMessage?.(journalHandler);
  api.onMessage?.((_message, context) => context?.journalBinding);
  api.onWeeklyMessage?.(weeklyHandler);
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
});
