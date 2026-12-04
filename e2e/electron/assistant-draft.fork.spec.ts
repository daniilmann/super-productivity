import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type FrameLocator,
  type Locator,
  type Page,
} from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const krRef = 'kr:10000000-0000-4000-8000-000000000001';
const krTitle = 'Измерение для прогона B2';
const input = { text: 'Как продвигается измерение?', krRef };
const replacement = { text: 'Что стоит обсудить на следующей встрече?' };
const pendingInput = { text: '🌱 Что проверить перед следующей встречей?' };
const scopes = {
  original: { profileId: 'native-draft', generation: 1 },
  otherProfile: { profileId: 'native-draft-other', generation: 1 },
  nextGeneration: { profileId: 'native-draft', generation: 2 },
};
const ready = { timeout: 8_000 };
const c1Url = pathToFileURL(
  path.resolve(__dirname, '../../electron/assistant-exchange/index.html'),
).href;

interface DraftEvidence {
  opened: { scope: (typeof scopes)[keyof typeof scopes]; krRef?: string };
  visibleChildren: number;
  children: number;
  origin: string;
  storagePath: string | null;
  row: unknown;
}

interface C1 {
  window: Page;
  draft: Locator;
  body: Locator;
  turns: Locator;
}

interface DraftApp {
  launch: () => Promise<ElectronApplication>;
  profile: string;
  expectNoPosts: () => Promise<void>;
}

interface PendingSave {
  input: unknown;
  cancelled: boolean;
}

declare global {
  var assistantDraftTest: {
    inspect: () => Promise<DraftEvidence>;
    selectScope: (scope: keyof typeof scopes) => void;
    failNextRead: () => void;
    holdNextSave: () => void;
    pendingSave: () => PendingSave | undefined;
    failPendingSave: () => void;
  };
}

const openC1 = async (app: ElectronApplication, open: Locator): Promise<C1> => {
  await open.click(ready);
  const c1Pages = (): Page[] => app.windows().filter((page) => page.url() === c1Url);
  await expect.poll(() => c1Pages().length, ready).toBe(1);
  const [c1] = c1Pages();
  assert.ok(c1);
  await expect
    .poll(
      () =>
        app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .filter((window) => window.getParentWindow() && window.isVisible())
            .map((window) => window.webContents.getURL()),
        ),
      ready,
    )
    .toEqual([c1Url]);
  const draft = c1.getByTestId('assistant-exchange-draft');
  await expect(draft).toBeEditable(ready);
  await expect(c1.getByTestId('assistant-dialogue-state')).toHaveText('', ready);
  return {
    window: c1,
    draft,
    body: c1.getByTestId('assistant-exchange-preview-body'),
    turns: c1.getByTestId('assistant-dialogue-turn'),
  };
};

const telosFrame = async (app: ElectronApplication): Promise<FrameLocator> =>
  (await app.firstWindow(ready)).frameLocator('iframe');

const openFromKr = async (app: ElectronApplication): Promise<C1> => {
  const telos = await telosFrame(app);
  const card = telos.getByRole('button', { name: krTitle, exact: true });
  // The card stays open between the three scope checks in the second process.
  const open = telos
    .getByRole('region', { name: 'Измерения' })
    .getByRole('button', { name: 'Ассистент', exact: true });
  await expect(card.or(open)).toBeVisible(ready);
  if (await card.isVisible()) await card.click(ready);
  return openC1(app, open);
};

const inspect = (app: ElectronApplication): Promise<DraftEvidence> =>
  app.evaluate(() => assistantDraftTest.inspect());

const expectPreview = async (
  c1: C1,
  text: string,
  context: { ref: string; text: string }[],
): Promise<void> => {
  await expect(c1.body).toBeVisible(ready);
  const preview: unknown = JSON.parse((await c1.body.textContent()) ?? '');
  expect(preview).toEqual({ input: text, context, history: [] });
  await expect(c1.turns).toHaveCount(0);
};

const withDraftApp = async (run: (fixture: DraftApp) => Promise<void>): Promise<void> => {
  const {
    TMPDIR,
    SP_ASSISTANT_DRAFT_E2E_ZIP: zip,
    SP_ASSISTANT_DRAFT_E2E_ZIP_SHA256: zipSha256,
  } = process.env;
  expect(process.versions.node).toBe('22.23.3');
  assert.ok(TMPDIR && path.isAbsolute(TMPDIR), 'Set an explicit absolute TMPDIR');
  assert.ok(zip && path.isAbsolute(zip), 'Set the absolute path to the pinned Telos ZIP');
  assert.ok(
    zipSha256 && /^[a-f0-9]{64}$/.test(zipSha256),
    'Set the independently known ZIP SHA-256',
  );
  const runRoot = await mkdtemp(path.join(await realpath(TMPDIR), 'sp-assistant-draft-'));
  const profile = path.join(runRoot, 'profile');
  const transcript = path.join(runRoot, 'transport.jsonl');
  try {
    await mkdir(profile);
    await writeFile(transcript, '');
    await run({
      profile,
      expectNoPosts: async () => {
        expect(await readFile(transcript, 'utf8')).toBe('');
      },
      launch: () =>
        electron.launch({
          cwd: path.resolve(__dirname, '../..'),
          args: [
            path.join(__dirname, 'assistant-draft-test-app.cjs'),
            `--user-data-dir=${profile}`,
            '--disable-background-networking',
            '--disable-component-update',
            '--disable-quic',
            '--proxy-server=http://127.0.0.1:9',
            '--proxy-bypass-list=<-loopback>',
            '--host-resolver-rules=MAP * ~NOTFOUND',
          ],
          env: {
            PATH: process.env.PATH ?? '',
            TMPDIR: runRoot,
            XDG_CONFIG_HOME: runRoot,
            XDG_CACHE_HOME: runRoot,
            XDG_DATA_HOME: runRoot,
            SP_ASSISTANT_DRAFT_E2E_ZIP: zip,
            SP_ASSISTANT_DRAFT_E2E_ZIP_SHA256: zipSha256,
          },
          chromiumSandbox: true,
          timeout: 15_000,
        }),
    });
  } finally {
    await rm(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
};

const krContext = [{ ref: krRef, text: krTitle }];
const expectRow = (row: unknown, fields: { text: string; krRef?: string }): void => {
  expect(row).toEqual({ fields, baseVer: '1', at: expect.any(Number) });
};
const attach = (name: string, value: unknown): Promise<void> =>
  test.info().attach(name, {
    body: JSON.stringify(value, null, 2),
    contentType: 'application/json',
  });

test('restores only the admitted Telos draft in a new Electron process', async () => {
  await withDraftApp(async ({ launch, profile, expectNoPosts }) => {
    const first = await launch();
    const firstProcess = first.process();
    const before =
      await test.step('Admit one input from the live Telos KR card', async () => {
        try {
          const c1 = await openFromKr(first);
          await expect(c1.draft).toHaveValue('');
          await c1.draft.fill(input.text);
          await expectPreview(c1, input.text, krContext);
          const result = await inspect(first);
          await attach('before-restart', { pid: firstProcess.pid, ...result });
          expect(result).toMatchObject({
            opened: { scope: scopes.original, krRef },
            children: 1,
            visibleChildren: 1,
          });
          await expectNoPosts();
          return result;
        } finally {
          await first.close();
        }
      });
    expect(firstProcess.exitCode, 'The first Electron process has exited').toBe(0);

    const second = await launch();
    try {
      expect(second.process().pid).not.toBe(firstProcess.pid);
      await test.step('Restart Electron and restore the same KR without a POST or history', async () => {
        const c1 = await openFromKr(second);
        const after = await inspect(second);
        await attach('after-restart', {
          pid: second.process().pid,
          ...after,
          value: await c1.draft.inputValue(),
        });
        expect(after).toMatchObject({
          opened: { scope: scopes.original, krRef },
          children: 1,
          visibleChildren: 1,
        });
        await expectNoPosts();
        await expect(c1.turns).toHaveCount(0);
        await expect(
          c1.draft,
          'C1 restores the exact owner input after Electron restart',
        ).toHaveValue(input.text, ready);
        await expectPreview(c1, input.text, krContext);

        // Defer these assertions until after the restore check so the unmodified
        // host reaches the restart even though it has no durable draft bridge.
        for (const storage of [before, after]) {
          expectRow(storage.row, input);
          expect(storage.storagePath?.startsWith(`${profile}${path.sep}`)).toBe(true);
        }
        expect(after.origin).toBe(before.origin);
        expect(after.storagePath).toBe(before.storagePath);
        await c1.window.close();
      });

      for (const scope of ['otherProfile', 'nextGeneration'] as const) {
        await test.step(`Keep the draft private from ${scope}`, async () => {
          await second.evaluate((_electron, name) => {
            assistantDraftTest.selectScope(name);
          }, scope);
          const c1 = await openFromKr(second);
          const evidence = await inspect(second);
          await attach(scope, evidence);
          expect(evidence).toMatchObject({
            opened: { scope: scopes[scope], krRef },
            children: 1,
            visibleChildren: 1,
          });
          await expect(c1.draft).toHaveValue('');
          await expect(c1.body).toBeHidden();
          await expect(c1.turns).toHaveCount(0);
          await c1.window.close();
        });
      }
    } finally {
      await second.close();
    }
    await expectNoPosts();
  });
});

test('protects the occupied Telos draft after a failed read and reports a cancelled save failure', async () => {
  await withDraftApp(async ({ launch, profile, expectNoPosts }) => {
    const app = await launch();
    try {
      const savedA =
        await test.step('Save input A from the KR card to IndexedDB', async () => {
          const card = await openFromKr(app);
          await expect(card.draft).toHaveValue('');
          await card.draft.fill(input.text);
          await expectPreview(card, input.text, krContext);
          const evidence = await inspect(app);
          expect(evidence.opened).toEqual({ scope: scopes.original, krRef });
          expect(evidence.storagePath?.startsWith(`${profile}${path.sep}`)).toBe(true);
          expectRow(evidence.row, input);
          await attach('draft-a', evidence);
          await card.window.close();
          return evidence;
        });

      const telos = await telosFrame(app);
      await telos.getByRole('button', { name: 'К списку', exact: true }).click(ready);
      await app.evaluate(() => {
        assistantDraftTest.failNextRead();
      });
      const c1 = await openC1(
        app,
        telos.getByRole('button', { name: 'Ассистент', exact: true }),
      );
      const warning = c1.window.locator('#draft-warning');
      const retry = c1.window.getByRole('button', { name: 'Повторить', exact: true });

      const savedB =
        await test.step('Recover the read and replace A only after the visible confirmation', async () => {
          await expect(c1.draft).toHaveValue('');
          await expect(c1.body).toBeHidden();
          await expect(
            c1.window.getByRole('button', { name: 'Снять', exact: true }),
          ).toBeHidden();
          await expect(c1.turns).toHaveCount(0);
          await expect(warning).toContainText('Не удалось прочитать черновик');
          await c1.draft.fill(replacement.text);
          await expectPreview(c1, replacement.text, []);
          await retry.click(ready);
          await expect(retry).toBeHidden(ready);
          const replace = c1.window.getByRole('button', {
            name: 'Заменить черновик текущим вводом',
            exact: true,
          });
          await expect(c1.draft).toHaveValue(replacement.text);
          const before = await inspect(app);
          await attach('before-replacement', before);
          expect(before).toEqual({
            ...savedA,
            opened: { scope: scopes.original, krRef: undefined },
          });
          await expectNoPosts();
          await expect(replace).toBeVisible(ready);
          await replace.click(ready);
          await expect(warning).toHaveText('', ready);
          await expectPreview(c1, replacement.text, []);
          const after = await inspect(app);
          await attach('after-replacement', after);
          expectRow(after.row, replacement);
          expect(after).toEqual({ ...before, row: after.row });
          await expectNoPosts();
          return after;
        });

      await test.step('Cancel while a write is pending, report its failure and retry the same input', async () => {
        const send = c1.window.getByTestId('assistant-exchange-send');
        const state = c1.window.getByTestId('assistant-dialogue-state');
        const pending = (): Promise<PendingSave | undefined> =>
          app.evaluate(() => assistantDraftTest.pendingSave());
        await app.evaluate(() => {
          assistantDraftTest.holdNextSave();
        });
        await c1.draft.fill(pendingInput.text);
        await expect
          .poll(pending, ready)
          .toEqual({ input: pendingInput, cancelled: false });
        await c1.window.getByTestId('assistant-exchange-cancel').click(ready);
        await expect
          .poll(pending, ready)
          .toEqual({ input: pendingInput, cancelled: true });
        await app.evaluate(() => {
          assistantDraftTest.failPendingSave();
        });
        await expect(state).toHaveText('Превью отменено.', ready);
        await expect(warning).toContainText(
          'Черновик не сохранён на этом устройстве.',
          ready,
        );
        await expect(retry).toBeVisible(ready);
        await expect(retry).toBeEnabled();
        await expect(c1.body).toBeHidden();
        await expect(send).toBeDisabled();
        await expect(c1.draft).toHaveValue(pendingInput.text);
        await expect(c1.turns).toHaveCount(0);
        const failed = await inspect(app);
        expect(failed).toEqual(savedB);
        await attach('cancelled-save-failure', failed);
        await expectNoPosts();

        await retry.click(ready);
        await expect(warning).toHaveText('', ready);
        await expectPreview(c1, pendingInput.text, []);
        const recovered = await inspect(app);
        expectRow(recovered.row, pendingInput);
        expect(recovered).toEqual({ ...savedB, row: recovered.row });
        await attach('after-save-retry', recovered);
        await expectNoPosts();
      });
    } finally {
      await app.close();
    }
  });
});
