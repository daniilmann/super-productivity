import {
  _electron as electron,
  expect,
  test as base,
  type ElectronApplication,
  type Locator,
  type Page,
} from '@playwright/test';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { recipient } from './assistant-exchange-test-ports.cjs';

const repoRoot = path.resolve(__dirname, '../..');

interface C1 {
  draft: Locator;
  body: Locator;
  recipient: Locator;
  send: Locator;
  cancel: Locator;
  state: Locator;
  turns: Locator;
}

interface TestPorts {
  loseNextAck: () => void;
  loseNextMeasurementAck: () => void;
  changeMeasurementSnapshot: () => void;
  inspect: () => {
    calls: Array<{ command: 'send' | 'status' | 'ack-lost'; id: string }>;
    offered: unknown[];
  };
  inspectMeasurements: () => MeasurementTrace;
  deliver: (index: number, status: number, body: unknown) => Promise<void>;
}

interface MeasurementScope {
  profileId: string;
  generation: number;
  lineId: string;
}

interface MeasurementSnapshot {
  bytes: string;
  wipeBytes: string | undefined;
}

interface MeasurementRow {
  krRef: string;
  proposalId: string;
  approvedValue: string;
}

interface MeasurementPreview {
  bindingId: string;
  rows: MeasurementRow[];
}

export interface MeasurementTrace {
  scope: MeasurementScope;
  snapshot: MeasurementSnapshot;
  offered: Array<{
    proposalId: string;
    turnId: string;
    krRef: string;
    quoteRef: { start: number; end: number };
    value: number;
  }>;
  lastMeasurementPreview?: MeasurementPreview;
  confirmations: MeasurementPreview[];
  attempts: Array<
    MeasurementRow & {
      attemptId: string;
      scope: MeasurementScope;
      snapshot: MeasurementSnapshot;
    }
  >;
  reads: Array<{ scope: MeasurementScope; attemptId: string }>;
  journal: Array<
    | { kind: 'offered'; proposalId: string; ver: string; value: number }
    | {
        kind: 'decision';
        proposalId: string;
        offeredVer: string;
        status: string;
        approvedValue: string;
      }
  >;
}

declare global {
  var assistantDialogueTest: TestPorts;
}

export const assistant = (page: Page): C1 => ({
  draft: page.getByTestId('assistant-exchange-draft'),
  body: page.getByTestId('assistant-exchange-preview-body'),
  recipient: page.getByTestId('assistant-exchange-preview-recipient'),
  send: page.getByTestId('assistant-exchange-send'),
  cancel: page.getByTestId('assistant-exchange-cancel'),
  state: page.getByTestId('assistant-dialogue-state'),
  turns: page.getByTestId('assistant-dialogue-turn'),
});

export interface DialogueFixture {
  app: ElectronApplication;
  main: Page;
  openC1: () => Promise<Page>;
  readPosts: () => Promise<unknown[]>;
  inspect: () => Promise<ReturnType<TestPorts['inspect']>>;
  deliver: (index: number, body: unknown, status?: number) => Promise<void>;
  manualWrite: (value: string) => Promise<void>;
}

export const test = base.extend<{ withMeasurements: boolean; dialogue: DialogueFixture }>(
  {
    withMeasurements: [false, { option: true }],
    dialogue: async ({ withMeasurements }, use, testInfo) => {
      const telos = process.env.TELOS_WORKTREE;
      if (withMeasurements && !telos) {
        throw new Error(
          'Set TELOS_WORKTREE to the Telos checkout for the C1 measurement tests',
        );
      }
      const profile = await mkdtemp(
        path.join(await realpath(tmpdir()), 'sp-assistant-dialogue-'),
      );
      const transcript = path.join(profile, 'transport.jsonl');
      try {
        await writeFile(transcript, '');
        const app = await electron.launch({
          cwd: repoRoot,
          args: [
            path.join(__dirname, 'assistant-dialogue-test-app.cjs'),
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
            TMPDIR: profile,
            XDG_CONFIG_HOME: profile,
            XDG_CACHE_HOME: profile,
            XDG_DATA_HOME: profile,
            SP_ASSISTANT_EXCHANGE_E2E_TRANSCRIPT: transcript,
            ...(withMeasurements && telos ? { TELOS_WORKTREE: path.resolve(telos) } : {}),
          },
          chromiumSandbox: true,
          timeout: 20_000,
        });
        try {
          const main = await app.firstWindow();
          const openC1 = async (): Promise<Page> => {
            const [page] = await Promise.all([
              app.waitForEvent('window'),
              main.getByTestId('assistant-exchange-open').click(),
            ]);
            await expect(page).toHaveURL(/^file:.*\/assistant-exchange\/index\.html$/);
            await expect(assistant(page).draft).toBeEditable();
            await expect
              .poll(() =>
                app.evaluate(
                  ({ app: electronApp, BrowserWindow }, urls) => {
                    const windows = BrowserWindow.getAllWindows();
                    const child = windows.find(
                      (item) => item.webContents.getURL() === urls.child,
                    );
                    const pid = child?.webContents.getOSProcessId();
                    return {
                      windowCount: windows.length,
                      hasExpectedParent:
                        child?.getParentWindow()?.webContents.getURL() === urls.parent,
                      visible: child?.isVisible(),
                      sandboxDisabled: electronApp.commandLine.hasSwitch('no-sandbox'),
                      sandboxed: electronApp
                        .getAppMetrics()
                        .find((item) => item.pid === pid)?.sandboxed,
                    };
                  },
                  { child: page.url(), parent: main.url() },
                ),
              )
              .toMatchObject({
                windowCount: 2,
                hasExpectedParent: true,
                visible: true,
                sandboxDisabled: false,
                ...(process.platform === 'darwin' ? { sandboxed: true } : {}),
              });
            return page;
          };
          await use({
            app,
            main,
            openC1,
            readPosts: async () =>
              (await readFile(transcript, 'utf8'))
                .split('\n')
                .filter(Boolean)
                .map((line): unknown => JSON.parse(line)),
            inspect: () => app.evaluate(() => globalThis.assistantDialogueTest.inspect()),
            deliver: (index, body, status = 200) =>
              app.evaluate(
                (_electron, delivery) =>
                  globalThis.assistantDialogueTest.deliver(
                    delivery.index,
                    delivery.status,
                    delivery.body,
                  ),
                { index, status, body },
              ),
            manualWrite: async (value) => {
              await main.getByLabel('Ручное измерение').fill(value);
              await main.getByRole('button', { name: 'Внести вручную' }).click();
              await expect(main.getByRole('status')).toHaveText(value);
            },
          });
        } finally {
          try {
            await testInfo.attach('synthetic-posts', {
              path: transcript,
              contentType: 'application/x-ndjson',
            });
          } finally {
            const child = app.process();
            if (child.exitCode === null && child.signalCode === null) {
              const exited = once(child, 'exit');
              child.kill('SIGKILL');
              await exited;
            }
          }
        }
      } finally {
        await rm(profile, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    },
  },
);

export const sendInput = async (
  c1: C1,
  input: string,
  readPosts: DialogueFixture['readPosts'],
  expectedPosts: unknown[],
): Promise<string> => {
  await c1.draft.fill(input);
  await expect(c1.body).toBeVisible();
  await expect(c1.recipient).toContainText(recipient.model);
  await expect(c1.recipient).toContainText(recipient.url);
  await expect(c1.send).toBeEnabled();
  const shownBody = await c1.body.innerText();
  expect(shownBody).toContain(JSON.stringify(input).slice(1, -1));
  expect(await readPosts(), 'Preparing a preview has no transport effect').toEqual(
    expectedPosts,
  );
  expectedPosts.push({
    recipient,
    bodyBase64: Buffer.from(shownBody, 'utf8').toString('base64'),
    syntheticCredential: true,
  });
  await c1.send.click();
  await expect.poll(readPosts).toEqual(expectedPosts);
  return shownBody;
};
