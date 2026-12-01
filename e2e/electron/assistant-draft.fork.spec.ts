import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Locator,
  type Page,
} from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const krRef = 'kr:10000000-0000-4000-8000-000000000001';
const krTitle = 'Измерение для прогона B2';
const input = { text: 'Как продвигается измерение?', krRef };
const scopes = {
  original: { profileId: 'native-draft', generation: 1 },
  otherProfile: { profileId: 'native-draft-other', generation: 1 },
  nextGeneration: { profileId: 'native-draft', generation: 2 },
};
const ready = { timeout: 8_000 };

interface DraftEvidence {
  opened: { scope: (typeof scopes)[keyof typeof scopes]; krRef: string };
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

declare global {
  var assistantDraftTest: {
    inspect: () => Promise<DraftEvidence>;
    selectScope: (scope: keyof typeof scopes) => void;
  };
}

const openFromKr = async (app: ElectronApplication): Promise<C1> => {
  const parent = await app.firstWindow(ready);
  const telos = parent.frameLocator('iframe');
  const card = telos.getByRole('button', { name: krTitle, exact: true });
  // The card stays open between the three scope checks in the second process.
  const open = telos
    .getByRole('region', { name: 'Измерения' })
    .getByRole('button', { name: 'Ассистент', exact: true });
  await expect(card.or(open)).toBeVisible(ready);
  if (await card.isVisible()) await card.click(ready);
  await open.click(ready);
  const c1Url = /^file:.*\/assistant-exchange\/index\.html$/;
  const findC1 = (): Page | undefined =>
    app.windows().find((page) => c1Url.test(page.url()));
  await expect.poll(() => Boolean(findC1()), ready).toBe(true);
  const c1 = findC1();
  assert.ok(c1);
  await expect
    .poll(
      () =>
        app.evaluate(
          ({ BrowserWindow }) =>
            BrowserWindow.getAllWindows().filter(
              (window) => window.getParentWindow() && window.isVisible(),
            ).length,
        ),
      ready,
    )
    .toBe(1);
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

test('restores only the admitted Telos draft in a new Electron process', async ({}, testInfo) => {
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
  const inspect = (app: ElectronApplication): Promise<DraftEvidence> =>
    app.evaluate(() => assistantDraftTest.inspect());
  const attach = (name: string, value: unknown): Promise<void> =>
    testInfo.attach(name, {
      body: JSON.stringify(value, null, 2),
      contentType: 'application/json',
    });
  const expectPreview = async (c1: C1): Promise<void> => {
    await expect(c1.body).toBeVisible(ready);
    expect(JSON.parse((await c1.body.textContent()) ?? '')).toEqual({
      input: input.text,
      context: [{ ref: krRef, text: krTitle }],
      history: [],
    });
    await expect(c1.turns).toHaveCount(0);
  };
  const launch = (): Promise<ElectronApplication> =>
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
    });

  try {
    await mkdir(profile);
    await writeFile(transcript, '');
    const first = await launch();
    const firstProcess = first.process();
    const before =
      await test.step('Admit one input from the live Telos KR card', async () => {
        try {
          const c1 = await openFromKr(first);
          await expect(c1.draft).toHaveValue('');
          await c1.draft.fill(input.text);
          await expectPreview(c1);
          const result = await inspect(first);
          await attach('before-restart', { pid: firstProcess.pid, ...result });
          expect(result).toMatchObject({
            opened: { scope: scopes.original, krRef },
            children: 1,
            visibleChildren: 1,
          });
          expect(await readFile(transcript, 'utf8')).toBe('');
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
        expect(await readFile(transcript, 'utf8')).toBe('');
        await expect(c1.turns).toHaveCount(0);
        await expect(
          c1.draft,
          'C1 restores the exact owner input after Electron restart',
        ).toHaveValue(input.text, ready);
        await expectPreview(c1);

        // Defer these assertions until after the restore check so the unmodified
        // host reaches the restart even though it has no durable draft bridge.
        for (const storage of [before, after]) {
          expect(storage.row).toEqual({
            fields: input,
            baseVer: '1',
            at: expect.any(Number),
          });
          expect(storage.storagePath?.startsWith(`${profile}${path.sep}`)).toBe(true);
        }
        expect(after.origin).toBe(before.origin);
        expect(after.storagePath).toBe(before.storagePath);
        await c1.window.close();
      });

      for (const scope of ['otherProfile', 'nextGeneration'] as const) {
        await test.step(`Keep the draft private from ${scope}`, async () => {
          await second.evaluate(
            (_electron, name) => assistantDraftTest.selectScope(name),
            scope,
          );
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
    expect(await readFile(transcript, 'utf8')).toBe('');
  } finally {
    await rm(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
