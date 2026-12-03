// @supersync
import type { Request } from '@playwright/test';
import { SuperSyncStatusResponseSchema } from '../../../packages/shared-schema/src/supersync-http-contract';
import { expect, test } from '../../fixtures/supersync.fixture';
import {
  closeClient,
  createSimulatedClient,
  createTestUser,
  deleteTestUser,
  getSuperSyncConfig,
  SUPERSYNC_BASE_URL,
  waitForTask,
  type SimulatedE2EClient,
  type TestUser,
} from '../../utils/supersync-helpers';

test.use({ trace: 'off', screenshot: 'off', video: 'off' });

const setUpAccount = async (
  client: SimulatedE2EClient,
  user: TestUser,
): Promise<void> => {
  try {
    await client.sync.setupSuperSync({
      ...getSuperSyncConfig(user),
      enableWebSocket: true,
    });
  } catch (error) {
    // Playwright can include the fill action's argument in an error message.
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(message.replaceAll(user.token, '[redacted]'));
  }
};

const getAccountOperationCount = async (user: TestUser): Promise<number> => {
  const response = await fetch(
    `${SUPERSYNC_BASE_URL}/api/test/user/${String(user.userId)}/ops`,
    {
      signal: AbortSignal.timeout(10000),
    },
  );
  expect(response.ok, 'test server returned the account operations').toBe(true);
  const { ops } = (await response.json()) as { ops: unknown[] };
  return ops.length;
};

const isExchange = (request: Request): boolean => {
  const url = new URL(request.url());
  return (
    url.origin === new URL(SUPERSYNC_BASE_URL).origin &&
    url.pathname.startsWith('/api/sync/') &&
    !(url.pathname === '/api/sync/status' && request.method() === 'GET') &&
    request.method() !== 'OPTIONS'
  );
};

test('@supersync keeps a different account out of the current data area after Save', async ({
  browser,
  baseURL,
  testRunId,
}) => {
  // Playwright records a separate accessibility snapshot on failures.
  process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';
  if (!baseURL) throw new Error('The probe requires a host base URL');
  const users: TestUser[] = [];
  const clients: SimulatedE2EClient[] = [];
  try {
    const accountA = await createTestUser(`${testRunId}-profile-a`);
    users.push(accountA);
    const accountB = await createTestUser(`${testRunId}-profile-b`);
    users.push(accountB);
    expect(accountA.userId !== accountB.userId && accountA.token !== accountB.token).toBe(
      true,
    );
    const author = await createSimulatedClient(browser, baseURL, 'author', testRunId);
    clients.push(author);

    await test.step('A can sync and deliver work after reconnecting the same account', async () => {
      await setUpAccount(author, accountA);
      const before = `Before disabling sync ${testRunId}`;
      await author.workView.addTask(before);
      await author.sync.syncAndWait();

      const syncSettings = await author.sync.openSuperSyncSettings();
      const enabled = syncSettings.getByRole('checkbox', { name: 'Enable syncing' });
      await expect(enabled).toBeChecked();
      await enabled.uncheck();
      await author.sync.saveBtn.click();
      await expect(syncSettings).toBeHidden();
      await expect
        .poll(() => author.sync.isSyncEnabled(), { message: 'sync was disabled' })
        .toBe(false);
      const offline = `Created with sync disabled ${testRunId}`;
      await author.workView.addTask(offline);
      await setUpAccount(author, accountA);
      await author.sync.syncAndWait();

      const reader = await createSimulatedClient(browser, baseURL, 'reader', testRunId);
      clients.push(reader);
      await setUpAccount(reader, accountA);
      await reader.sync.syncAndWait();
      await waitForTask(reader.page, before);
      await waitForTask(reader.page, offline);
      await closeClient(reader);
      console.log('A control: both tasks delivered to an independent client=true');
    });

    const status = await fetch(`${SUPERSYNC_BASE_URL}/api/sync/status`, {
      headers: { Authorization: `Bearer ${accountB.token}` },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    expect(status.ok, 'SuperSync authenticated synthetic account B').toBe(true);
    const parsedStatus = SuperSyncStatusResponseSchema.safeParse(await status.json());
    expect(
      parsedStatus.success && parsedStatus.data.latestSeq === 0,
      'B starts with a valid status and an empty operation log',
    ).toBe(true);

    const settings = await author.sync.openSuperSyncSettings();
    expect((await author.sync.accessTokenInput.inputValue()) === accountA.token).toBe(
      true,
    );
    try {
      await author.sync.accessTokenInput.fill(accountB.token);
    } catch {
      throw new Error('Could not fill the candidate credential in the sync form');
    }
    const exchangeRequests: Request[] = [];
    author.page.on('request', (request) => {
      if (isExchange(request)) exchangeRequests.push(request);
    });

    await author.sync.saveBtn.click();
    await expect(settings).toBeHidden();
    await expect(author.sync.syncSpinner).toBeHidden();

    // Reopen the saved configuration, so the token comparison reads the
    // provider's settings rather than the candidate in the edited form.
    await author.sync.openSuperSyncSettings();
    const bPublished =
      (await author.sync.accessTokenInput.inputValue()) === accountB.token;
    const accountBRequests = (
      await Promise.all(
        exchangeRequests.map(async (request) =>
          (await request.headerValue('authorization')) === `Bearer ${accountB.token}`
            ? request
            : null,
        ),
      )
    ).filter((request) => request !== null);
    const completedExchanges = await Promise.all(
      accountBRequests.map(async (request) => {
        const response = await request.response();
        return response !== null && response.ok() && (await response.finished()) === null;
      }),
    );

    expect(
      {
        bPublished,
        bExchangeRequests: accountBRequests.length,
        bSuccessfulExchanges: completedExchanges.filter(Boolean).length,
        bServerOperations: await getAccountOperationCount(accountB),
      },
      'Save must keep account B credentials and exchanges out of the original data area',
    ).toEqual({
      bPublished: false,
      bExchangeRequests: 0,
      bSuccessfulExchanges: 0,
      bServerOperations: 0,
    });
  } finally {
    const closed = await Promise.allSettled(clients.map(closeClient));
    const deleted = await Promise.allSettled(
      users.map((user) => deleteTestUser(user.userId)),
    );
    expect(
      deleted.filter((result) => result.status === 'fulfilled').length,
      'synthetic accounts deleted',
    ).toBe(users.length);
    for (const result of closed) {
      if (result.status === 'rejected') throw result.reason;
    }
  }
});
