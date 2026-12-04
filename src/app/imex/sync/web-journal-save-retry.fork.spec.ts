import { filter, firstValueFrom, timeout } from 'rxjs';
import {
  BOUND,
  PREVIOUS_PRIVATE,
  PREVIOUS_PUBLIC,
  WebJournalSaveFixture,
} from './web-journal-settings.setup.fork.spec';

describe('ordinary journal Save retry', () => {
  const expectRetryAfter = async (failure: 'fetch' | 'body'): Promise<void> => {
    const fixture = new WebJournalSaveFixture();
    await fixture.seed(BOUND);
    await fixture.boot();
    const originalGeneration = fixture.profile.captureGeneration;
    expect(originalGeneration).toBeDefined();
    const online = spyOnProperty(navigator, 'onLine').and.returnValue(true);
    fixture.fetchStatus.calls.reset();
    let response: Response | undefined;
    if (failure === 'body') {
      const body = new ReadableStream<Uint8Array>(
        {
          start: (controller) => {
            controller.enqueue(new TextEncoder().encode('{"latestSeq":'));
          },
          pull: (controller) => {
            online.and.returnValue(false);
            controller.error(new TypeError('network connection was lost'));
          },
        },
        { highWaterMark: 0 },
      );
      response = new Response(body, {
        status: 200,
        headers: [['Content-Type', 'application/json']],
      });
      fixture.fetchStatus.and.resolveTo(response);
    } else {
      online.and.returnValue(false);
      fixture.fetchStatus.and.rejectWith(new TypeError('Failed to fetch'));
    }

    expect(
      await fixture.settings.updateSettingsFromForm(PREVIOUS_PUBLIC, true),
    ).toBeFalse();
    expect(fixture.profile.canExchange).toBeFalse();
    expect(fixture.fetchStatus.calls.count()).toBe(1);
    if (response) expect(response.bodyUsed).toBeTrue();

    online.and.returnValue(true);
    fixture.fetchStatus.and.callFake((input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.url).toBe(`${PREVIOUS_PRIVATE.baseUrl}/api/sync/status`);
      expect(request.headers.get('Authorization')).toBe(
        `Bearer ${PREVIOUS_PRIVATE.accessToken}`,
      );
      return Promise.resolve(
        Response.json({
          latestSeq: 0,
          devicesOnline: 0,
          storageUsedBytes: 0,
          storageQuotaBytes: 4096,
        }),
      );
    });
    const resumed = firstValueFrom(
      fixture.profile.exchangeAllowed$.pipe(filter(Boolean), timeout(1500)),
    );
    window.dispatchEvent(new Event('online'));
    await resumed;
    expect(fixture.fetchStatus.calls.count()).toBe(2);
    expect(fixture.profile.captureGeneration).toBeDefined();
    expect(fixture.profile.captureGeneration).not.toBe(originalGeneration);
    expect(fixture.durablePublic).toEqual(PREVIOUS_PUBLIC);
    expect(await fixture.superSync.privateCfg.load()).toEqual(PREVIOUS_PRIVATE);
  };

  it('rechecks the same saved profile on browser online after a temporary network failure', () =>
    expectRetryAfter('fetch'));

  it('rechecks the same saved profile on browser online after losing the HTTP 200 response body', () =>
    expectRetryAfter('body'));
});
