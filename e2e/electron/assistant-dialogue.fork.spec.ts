import {
  _electron as electron,
  expect,
  test,
  type Locator,
  type Page,
} from '@playwright/test';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repoRoot = path.resolve(__dirname, '../..');
const krRef = 'selected-kr';
const maxTurnBytes = 256 * 1024;
const firstInput = 'Что известно об удержании участников?';
const secondInput = '🌱 Cafe\u0301\nИзмерено 12, предыдущее значение 13.';
const firstObservation = 'Есть предыдущее измерение.';
const secondObservation = 'Результаты двух измерений различаются.';
const assumption = 'Повторное измерение может прояснить разницу.';
const quoteRef = { start: secondInput.indexOf('12'), end: secondInput.indexOf('12') + 2 };
const proposal = { kind: 'kr-measurement', krRef, quoteRef, value: 12 };

interface Reply {
  observations: Array<{ text: string; sourceRef: string }>;
  assumptions: Array<{ text: string }>;
  proposals: (typeof proposal)[];
}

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
  inspect: () => {
    calls: Array<{ command: 'send' | 'status' | 'ack-lost'; id: string }>;
    offered: unknown[];
  };
  deliver: (index: number, status: number, body: unknown) => Promise<void>;
}

declare global {
  var assistantDialogueTest: TestPorts;
}

const recipient = {
  providerId: 'synthetic-provider',
  model: 'synthetic-model',
  url: 'https://assistant.invalid/turns',
  method: 'POST',
};

const reply = (observation: string, proposals: Reply['proposals'] = []): Reply => ({
  observations: [{ text: observation, sourceRef: krRef }],
  assumptions: [{ text: assumption }],
  proposals,
});

const assistant = (page: Page): C1 => ({
  draft: page.getByTestId('assistant-exchange-draft'),
  body: page.getByTestId('assistant-exchange-preview-body'),
  recipient: page.getByTestId('assistant-exchange-preview-recipient'),
  send: page.getByTestId('assistant-exchange-send'),
  cancel: page.getByTestId('assistant-exchange-cancel'),
  state: page.getByTestId('assistant-dialogue-state'),
  turns: page.getByTestId('assistant-dialogue-turn'),
});

test('continues a trusted dialogue and keeps manual work and the latest draft available', async ({}, testInfo) => {
  const profile = await mkdtemp(
    path.join(await realpath(tmpdir()), 'sp-assistant-dialogue-'),
  );
  const transcript = path.join(profile, 'transport.jsonl');
  try {
    await writeFile(transcript, '');
    const app = await electron.launch({
      cwd: repoRoot,
      args: [
        process.env.SP_ASSISTANT_EXCHANGE_E2E_APP_DIR ??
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
      },
      chromiumSandbox: true,
      timeout: 20_000,
    });

    try {
      const readPosts = async (): Promise<unknown[]> =>
        (await readFile(transcript, 'utf8'))
          .split('\n')
          .filter(Boolean)
          .map((line): unknown => JSON.parse(line));
      const inspect = (): Promise<ReturnType<TestPorts['inspect']>> =>
        app.evaluate(() => globalThis.assistantDialogueTest.inspect());
      const deliver = (index: number, body: unknown, status = 200): Promise<void> =>
        app.evaluate(
          (_electron, delivery) =>
            globalThis.assistantDialogueTest.deliver(
              delivery.index,
              delivery.status,
              delivery.body,
            ),
          { index, status, body },
        );

      const main = await app.firstWindow();
      const openC1 = async (): Promise<Page> => {
        const [page] = await Promise.all([
          app.waitForEvent('window'),
          main.getByTestId('assistant-exchange-open').click(),
        ]);
        await expect(page).toHaveURL(/^file:.*\/assistant-exchange\/index\.html$/);
        const surface = await app.evaluate(({ app: electronApp, BrowserWindow }, url) => {
          const window = BrowserWindow.getAllWindows().find(
            (item) => item.webContents.getURL() === url,
          );
          const pid = window?.webContents.getOSProcessId();
          return {
            separate: Boolean(window?.getParentWindow()),
            sandboxDisabled: electronApp.commandLine.hasSwitch('no-sandbox'),
            sandboxed: electronApp.getAppMetrics().find((item) => item.pid === pid)
              ?.sandboxed,
          };
        }, page.url());
        expect(surface).toMatchObject({ separate: true, sandboxDisabled: false });
        if (process.platform === 'darwin') expect(surface.sandboxed).toBe(true);
        await expect(assistant(page).draft).toBeEditable();
        return page;
      };

      const page = await test.step(
        'Open the existing trusted C1 from the manual window',
        openC1,
      );
      const c1 = assistant(page);
      const expectedPosts: unknown[] = [];
      const send = async (input: string): Promise<string> => {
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

      const manualWrite = async (value: string): Promise<void> => {
        await main.getByLabel('Ручное измерение').fill(value);
        await main.getByRole('button', { name: 'Внести вручную' }).click();
        await expect(main.getByRole('status')).toHaveText(value);
      };

      await test.step('Show the exact preview, send explicitly and complete a manual action while the POST is held', async () => {
        await send(firstInput);
        await expect(c1.send).toBeDisabled();
        await manualWrite('7');
        expect(await readPosts()).toEqual(expectedPosts);
        await deliver(0, reply(firstObservation));
      });

      await test.step('Show the first reply in the trusted dialogue', async () => {
        const observations = c1.turns
          .first()
          .getByTestId('assistant-dialogue-observations');
        await expect(
          observations,
          'C1 renders the admitted first response',
        ).toContainText(firstObservation);
        await expect(observations.getByRole('link')).toHaveAttribute(
          'data-source-ref',
          krRef,
        );
        await expect(c1.turns.first()).toContainText(firstInput);
        await expect(
          c1.turns.first().getByTestId('assistant-dialogue-assumptions'),
        ).toContainText(assumption);
        await expect(
          c1.turns.first().getByTestId('assistant-dialogue-proposal'),
        ).toHaveCount(0);
        expect((await inspect()).offered).toEqual([]);
      });

      await test.step('Continue in the same form and recover the original ID after ACK loss', async () => {
        await app.evaluate(() => {
          globalThis.assistantDialogueTest.loseNextAck();
        });
        const shownBody = JSON.parse(await send(secondInput)) as unknown;
        const firstSend = (await inspect()).calls.find(
          ({ command }) => command === 'send',
        );
        expect(shownBody).toMatchObject({
          input: secondInput,
          context: [{ ref: krRef, text: 'Удержание участников' }],
          history: [
            {
              turnId: firstSend?.id,
              input: firstInput,
              response: reply(firstObservation),
            },
          ],
        });
        await expect
          .poll(
            async () => {
              const { calls } = await inspect();
              const loss = calls.findIndex(({ command }) => command === 'ack-lost');
              return (
                loss >= 0 &&
                calls
                  .slice(loss + 1)
                  .some(
                    ({ command, id }) => command === 'status' && id === calls[loss].id,
                  )
              );
            },
            { message: 'C1 automatically checks status for the ID whose ACK was lost' },
          )
          .toBe(true);
        await deliver(1, reply(secondObservation, [proposal]));
        await expect(c1.turns).toHaveCount(2);
        const second = c1.turns.nth(1);
        await expect(second).toContainText(secondInput, { useInnerText: true });
        const observations = second.getByTestId('assistant-dialogue-observations');
        await expect(observations).toContainText(secondObservation);
        await expect(observations.getByRole('link')).toHaveAttribute(
          'data-source-ref',
          krRef,
        );
        await expect(second.getByTestId('assistant-dialogue-assumptions')).toContainText(
          assumption,
        );
        const offered = second.getByTestId('assistant-dialogue-proposal');
        await expect(offered).toContainText('12');
        await expect(offered).toHaveAttribute('data-kr-ref', krRef);
        const trace = await inspect();
        const sends = trace.calls.filter(({ command }) => command === 'send');
        expect(sends).toHaveLength(2);
        expect(sends[1].id).not.toBe(sends[0].id);
        expect(trace.offered).toEqual([
          expect.objectContaining({ turnId: sends[1].id, krRef, quoteRef, value: 12 }),
        ]);
        expect(await readPosts()).toEqual(expectedPosts);
        await expect(main.getByRole('status')).toHaveText('7');
      });

      await test.step('Keep the last permissible input on timeout and provider refusal', async () => {
        const timedOut = 'Сверим динамику по этому КР.';
        await send(timedOut);
        await expect(c1.state).toHaveAttribute('data-state', 'unknown', {
          timeout: 12_000,
        });
        await expect(c1.state).toBeVisible();
        await expect(c1.draft).toHaveValue(timedOut);
        await manualWrite('8');
        const refused = 'Проверим, достаточно ли контекста.';
        await send(refused);
        await deliver(3, {}, 503);
        await expect(c1.state).toHaveAttribute('data-state', 'failed');
        await expect(c1.state).toBeVisible();
        await expect(c1.draft).toHaveValue(refused);
        expect(await readPosts()).toEqual(expectedPosts);
      });

      await test.step('Cancel while waiting and keep a newer draft across a reopened C1', async () => {
        await send(secondInput);
        await c1.cancel.click();
        const newest = 'Новый допустимый черновик остаётся в форме.';
        await c1.draft.fill(newest);
        await expect(c1.body).toContainText(newest);
        const lateObservation = 'Запоздалый результат не относится к новому черновику.';
        await deliver(2, reply(lateObservation));
        await expect(page.getByText(lateObservation, { exact: true })).toHaveCount(0);
        await expect(c1.draft).toHaveValue(newest);
        await expect(c1.body).toContainText(newest);
        await c1.draft.fill('x'.repeat(maxTurnBytes + 1));
        await expect(c1.body).toBeHidden();
        await expect(c1.send).toBeDisabled();
        await page.close();
        const reopened = await openC1();
        await expect(assistant(reopened).draft).toHaveValue(newest);
        await deliver(4, reply(lateObservation, [proposal]));
        await expect(reopened.getByText(lateObservation, { exact: true })).toHaveCount(0);
        await expect(assistant(reopened).draft).toHaveValue(newest);
        await expect(assistant(reopened).turns).toHaveCount(0);
        await expect(reopened.getByText(assumption, { exact: true })).toHaveCount(0);
        expect((await inspect()).offered).toHaveLength(1);
        expect(await readPosts()).toEqual(expectedPosts);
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
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
