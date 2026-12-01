import { _electron as electron, expect, test, type Page } from '@playwright/test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const portsPath = path.join(__dirname, 'assistant-exchange-test-ports.cjs');
const repoRoot = path.resolve(__dirname, '../..');

interface Recipient {
  providerId: string;
  model: string;
  url: string;
  method: 'POST';
}

// The same CommonJS fixture is loaded directly by the candidate's Electron main.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { recipient }: { recipient: Recipient } = require(portsPath);

const readTranscript = async (file: string): Promise<unknown[]> => {
  const contents = await readFile(file, 'utf8');
  return contents
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
};

const getTargetId = async (page: Page): Promise<string> => {
  const session = await page.context().newCDPSession(page);
  try {
    const { targetInfo } = await session.send('Target.getTargetInfo');
    return targetInfo.targetId;
  } finally {
    await session.detach();
  }
};

test('opens the trusted assistant, cancels a preview and sends only the next shown body', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'sp-assistant-exchange-'));
  try {
    const transcript = path.join(profile, 'transport.jsonl');
    await writeFile(transcript, '');
    const app = await electron.launch({
      cwd: repoRoot,
      args: [
        process.env.SP_ASSISTANT_EXCHANGE_E2E_APP_DIR ?? repoRoot,
        `--user-data-dir=${profile}`,
        '--disable-background-networking',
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
        NODE_ENV: 'PROD',
        SP_ASSISTANT_EXCHANGE_E2E_PORTS: portsPath,
        SP_ASSISTANT_EXCHANGE_E2E_TRANSCRIPT: transcript,
      },
      chromiumSandbox: true,
      timeout: 20_000,
    });
    let expectedPost: {
      recipient: Recipient;
      bodyBase64: string;
      syntheticCredential: true;
    };
    try {
      const main = await app.firstWindow();
      await expect(main.locator('app-root > *').first()).toBeAttached();
      const open = main.getByTestId('assistant-exchange-open');
      await expect(open, 'The admitted caller can open the trusted C1').toBeVisible();
      expect(await readFile(`${transcript}.ready`, 'utf8')).toBe('ready\n');
      const [c1] = await Promise.all([app.waitForEvent('window'), open.click()]);
      const draft = c1.getByTestId('assistant-exchange-draft');
      await expect(draft).toBeVisible();

      const mainTarget = await getTargetId(main);
      const c1Target = await getTargetId(c1);
      const surface = await app.evaluate(
        ({ app: electronApp, webContents }, targets) => {
          const mainContents = webContents.fromDevToolsTargetId(targets.mainTarget);
          const c1Contents = webContents.fromDevToolsTargetId(targets.c1Target);
          const processId = c1Contents?.getOSProcessId();
          return {
            separate: !!mainContents && !!c1Contents && mainContents.id !== c1Contents.id,
            url: c1Contents?.getURL(),
            sandboxed: electronApp.getAppMetrics().find(({ pid }) => pid === processId)
              ?.sandboxed,
            sandboxDisabled: electronApp.commandLine.hasSwitch('no-sandbox'),
          };
        },
        { mainTarget, c1Target },
      );
      expect(surface).toMatchObject({
        separate: true,
        url: expect.stringMatching(/^file:/),
        sandboxDisabled: false,
      });
      if (process.platform === 'darwin') {
        expect(surface.sandboxed, 'The C1 renderer is sandboxed by macOS').toBe(true);
      }

      const body = c1.getByTestId('assistant-exchange-preview-body');
      const send = c1.getByTestId('assistant-exchange-send');
      await draft.fill('Отменённый черновик');
      await expect(body).toContainText('Отменённый черновик', { useInnerText: true });
      await expect(send).toBeEnabled();
      expect(await readTranscript(transcript)).toEqual([]);

      await c1.getByTestId('assistant-exchange-cancel').click();
      await expect(body).toBeHidden();
      await expect(send).toBeDisabled();
      expect(await readTranscript(transcript)).toEqual([]);

      await draft.fill('Цель 🌱\nCafe\u0301');
      await expect(body).toContainText('Цель 🌱', { useInnerText: true });
      await expect(c1.getByTestId('assistant-exchange-preview-recipient')).toContainText(
        recipient.url,
      );
      await expect(send).toBeEnabled();
      await expect(body).toBeVisible();
      const shownBody = await body.innerText();
      expectedPost = {
        recipient,
        bodyBase64: Buffer.from(shownBody, 'utf8').toString('base64'),
        syntheticCredential: true,
      };
      expect(await readTranscript(transcript)).toEqual([]);
      await send.click();
      await expect.poll(() => readTranscript(transcript)).toEqual([expectedPost]);
    } finally {
      await app.close();
    }
    expect(await readTranscript(transcript)).toEqual([expectedPost]);
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
