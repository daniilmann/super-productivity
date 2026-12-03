import { uuidv7 } from '../util/uuid-v7';
import { sha256 } from './save-confirmation/receipt-store';
import { bootJournalEditor } from './testing/journal-editor.fixtures.fork.spec';

describe('installed editor with the legacy message format', () => {
  it('saves familiar goal and KR values and reads their receipts through the old API', async () => {
    const editor = await bootJournalEditor();
    const view = await editor.open();
    const at = Date.UTC(2026, 11, 1);
    const writes = [
      {
        key: 'annual-goal:' + uuidv7(),
        base: 'absent',
        value: JSON.stringify({
          at,
          kind: 'annual-goal',
          statement: 'Read',
          status: 'active',
          v: 2,
          ver: uuidv7(),
        }),
      },
      {
        key: 'kr-value:' + uuidv7(),
        base: 'absent',
        value: JSON.stringify({
          at,
          kind: 'kr-value',
          krKey: 'kr:' + uuidv7(),
          v: 2,
          value: '2',
          ver: uuidv7(),
        }),
      },
    ];
    try {
      const requestId = uuidv7();
      const plan = { v: 2, origin: 'manual', writes };
      expect(
        await view.send(requestId, { cmd: 'apply', requestId, plan }, false),
      ).toEqual({
        transferred: 2,
        contextual: false,
      });
      const keys = writes.map(({ key }) => key);
      await editor.acknowledge(keys);
      const receipts = await view.api.getSyncedDataSaveState(keys);
      for (const { key, value } of writes) {
        expect(receipts.keys[key]).toEqual({
          state: 'saved',
          savedAt: jasmine.any(Number),
          valueSha256: await sha256(new TextEncoder().encode(value)),
        });
      }
    } finally {
      view.close();
    }
  });
});
