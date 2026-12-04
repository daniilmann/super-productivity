import type { SuperSyncStatusResponse } from '@sp/shared-schema/supersync-http-contract';
import { admitJournalProfile } from './journal-profile-admission';

type Provenance =
  | { kind: 'clean' }
  | { kind: 'bound'; userId: number }
  | { kind: 'unknown' };

interface AdmissionRequest {
  readonly attemptId: number;
  readonly endpoint: string;
  readonly bearerToken: string;
  readonly area: Readonly<{
    id: string;
    trustedEndpoint: string;
    provenance: Readonly<Provenance>;
  }>;
}

interface VerifiedBinding {
  readonly attemptId: number;
  readonly areaId: string;
  readonly endpoint: string;
  readonly userId: number;
}

interface AdmissionHost {
  isCurrent(attemptId: number): boolean;
  // The host owns the durable transition and must check the attempt before committing.
  commitBinding(binding: VerifiedBinding): Promise<void>;
}

type AdmissionResult =
  | { status: 'closed' }
  | { status: 'ready'; areaId: string; generation: string };

type Admit = (request: AdmissionRequest, host: AdmissionHost) => Promise<AdmissionResult>;

const isAdmission = (candidate: unknown): candidate is Admit =>
  typeof candidate === 'function';
const admissionExport: unknown = admitJournalProfile satisfies Admit;
if (!isAdmission(admissionExport)) {
  throw new Error('Expected the admitJournalProfile export');
}
const admit = admissionExport;

const ENDPOINT = 'https://journal-sync.invalid';
const AREA_ID = 'synthetic-area';
const USER_A = 101;
const USER_B = 102;
const EMAIL = 'fixture@journal.invalid';
const STATUS_BODY: SuperSyncStatusResponse = {
  latestSeq: 0,
  devicesOnline: 0,
  storageUsedBytes: 0,
  storageQuotaBytes: 4096,
};

const base64Url = (value: string): string =>
  btoa(value).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

// Only the fetch double supplies authentication evidence. These JWTs have no real signature.
const tokenFor = (userId: number): string =>
  [
    base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
    base64Url(JSON.stringify({ userId, email: EMAIL, tokenVersion: 1 })),
    base64Url('synthetic-signature'),
  ].join('.');

const requestFor = (provenance: Provenance): AdmissionRequest => ({
  attemptId: 1,
  endpoint: ENDPOINT,
  bearerToken: tokenFor(USER_A),
  area: { id: AREA_ID, trustedEndpoint: ENDPOINT, provenance },
});

const defer = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
};

describe('journal profile admission', () => {
  let fetchStatus: jasmine.Spy<typeof fetch>;
  let commitBinding: jasmine.Spy<AdmissionHost['commitBinding']>;
  let host: AdmissionHost;
  let currentAttempt: number;

  beforeEach(() => {
    currentAttempt = 1;
    fetchStatus = spyOn(globalThis, 'fetch');
    fetchStatus.and.callFake(() => Promise.resolve(Response.json(STATUS_BODY)));
    commitBinding = jasmine.createSpy<AdmissionHost['commitBinding']>('commitBinding');
    commitBinding.and.resolveTo();
    host = {
      isCurrent: (attemptId) => attemptId === currentAttempt,
      commitBinding,
    };
  });

  const expectStatusRequest = (request: AdmissionRequest, index = 0): void => {
    const call = fetchStatus.calls.all().at(index);
    if (!call) {
      fail('Expected an authenticated status request');
      return;
    }
    const [input, init] = call.args;
    let wire: Request;
    try {
      wire = new Request(input, init);
    } catch {
      fail('Could not normalize the status request');
      return;
    }
    expect(wire.url === `${request.area.trustedEndpoint}/api/sync/status`)
      .withContext('status URL must use the pinned endpoint')
      .toBeTrue();
    expect(wire.method).toBe('GET');
    expect(wire.cache).toBe('no-store');
    expect(wire.redirect).toBe('error');
    expect(wire.headers.get('Authorization') === `Bearer ${request.bearerToken}`)
      .withContext('status must authenticate the exact candidate bytes')
      .toBeTrue();
  };

  const expectCommittedBinding = (request: AdmissionRequest): void => {
    expect(commitBinding.calls.count()).toBe(1);
    const binding = commitBinding.calls.all().at(0)?.args[0];
    expect(binding?.attemptId === request.attemptId).toBeTrue();
    expect(binding?.areaId === request.area.id).toBeTrue();
    expect(binding?.endpoint === request.area.trustedEndpoint).toBeTrue();
    expect(binding?.userId === USER_A).toBeTrue();
    expect(
      Object.keys(binding ?? {})
        .sort()
        .join(',') === 'areaId,attemptId,endpoint,userId',
    )
      .withContext('host binding carries only the verified identity and attempt')
      .toBeTrue();
  };

  const expectReady = (result: AdmissionResult): string | undefined => {
    expect(result.status === 'ready').toBeTrue();
    expect(Object.keys(result).sort().join(',') === 'areaId,generation,status')
      .withContext('ready result exposes only the public area and generation')
      .toBeTrue();
    if (result.status === 'ready') {
      expect(result.areaId === AREA_ID).toBeTrue();
      expect(
        typeof result.generation === 'string' && result.generation.length > 0,
      ).toBeTrue();
      expect(
        typeof result.generation === 'string' &&
          !result.generation.includes(EMAIL) &&
          !result.generation.includes(tokenFor(USER_A)) &&
          result.generation !== String(USER_A),
      )
        .withContext('generation must not expose candidate identity or credentials')
        .toBeTrue();
      return result.generation;
    }
    return undefined;
  };

  const expectClosed = (result: AdmissionResult): void => {
    expect(result.status === 'closed').toBeTrue();
    expect(Object.keys(result).join(',') === 'status')
      .withContext('closed result exposes no candidate details')
      .toBeTrue();
  };

  it('admits a proven clean area only after authenticated status and durable completion', async () => {
    const request = requestFor({ kind: 'clean' });
    const status = defer<Response>();
    const commitStarted = defer<undefined>();
    const durable = defer<undefined>();
    fetchStatus.and.returnValue(status.promise);
    commitBinding.and.callFake(() => {
      commitStarted.resolve(undefined);
      return durable.promise;
    });

    const progress = jasmine.createSpy('admission resolved');
    const admission = admit(request, host).then((result) => {
      progress();
      return result;
    });
    await Promise.resolve();
    expect(fetchStatus.calls.count()).toBe(1);
    expectStatusRequest(request);
    expect(commitBinding.calls.count()).toBe(0);
    expect(progress).not.toHaveBeenCalled();

    // Status is deliberately shaped like a valid response with an unrelated extra claim.
    status.resolve(Response.json({ ...STATUS_BODY, userId: USER_B }));
    await Promise.race([commitStarted.promise, admission]);
    expectCommittedBinding(request);
    expect(progress).not.toHaveBeenCalled();
    expect(fetchStatus.calls.count()).toBe(1);

    durable.resolve(undefined);
    expectReady(await admission);
    expect(fetchStatus.calls.count()).toBe(1);
  });

  it('opens a fresh generation on a verified return to A with one status request', async () => {
    const initialGeneration = expectReady(
      await admit(requestFor({ kind: 'clean' }), host),
    );
    fetchStatus.calls.reset();
    commitBinding.calls.reset();
    currentAttempt = 2;
    const request = { ...requestFor({ kind: 'bound', userId: USER_A }), attemptId: 2 };

    const generation = expectReady(await admit(request, host));

    expect(generation !== initialGeneration).toBeTrue();
    expect(fetchStatus.calls.count()).toBe(1);
    expectStatusRequest(request);
    expectCommittedBinding(request);
  });

  const failedStatusCases: readonly {
    name: string;
    respond: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  }[] = [
    {
      name: 'an HTTP 401 with an otherwise valid status body',
      respond: () => Promise.resolve(Response.json(STATUS_BODY, { status: 401 })),
    },
    {
      name: 'a redirect',
      respond: (input, init) =>
        new Request(input, init).redirect === 'error'
          ? Promise.reject(new TypeError('Redirect refused'))
          : Promise.resolve(Response.json(STATUS_BODY)),
    },
    {
      name: 'a status body that violates the shared schema',
      respond: () =>
        Promise.resolve(Response.json({ ...STATUS_BODY, storageUsedBytes: '0' })),
    },
    {
      name: 'a network rejection',
      respond: () => Promise.reject(new TypeError('Synthetic network failure')),
    },
  ];

  for (const { name, respond } of failedStatusCases) {
    it(`stays closed after ${name} without retrying`, async () => {
      const request = requestFor({ kind: 'bound', userId: USER_A });
      fetchStatus.and.callFake(respond);

      expectClosed(await admit(request, host));

      expect(fetchStatus.calls.count()).toBe(1);
      expectStatusRequest(request);
      expect(commitBinding.calls.count()).toBe(0);
    });
  }

  it('lets the server reject an unusable token before requiring a local subject', async () => {
    const request = { ...requestFor({ kind: 'clean' }), bearerToken: 'synthetic-opaque' };
    fetchStatus.and.resolveTo(Response.json(STATUS_BODY, { status: 401 }));

    expectClosed(await admit(request, host));

    expect(fetchStatus.calls.count()).toBe(1);
    expectStatusRequest(request);
    expect(commitBinding.calls.count()).toBe(0);
  });

  it('keeps an authenticated candidate closed when the area provenance is unknown', async () => {
    const request = requestFor({ kind: 'unknown' });

    expectClosed(await admit(request, host));

    expect(fetchStatus.calls.count()).toBe(1);
    expectStatusRequest(request);
    expect(commitBinding.calls.count()).toBe(0);
  });

  it('keeps a return closed when the candidate endpoint differs from the pinned endpoint', async () => {
    const request = {
      ...requestFor({ kind: 'bound', userId: USER_A }),
      endpoint: 'https://other-journal-sync.invalid',
    };

    expectClosed(await admit(request, host));

    expect(fetchStatus.calls.count()).toBe(0);
    expect(commitBinding.calls.count()).toBe(0);
  });

  it('keeps a return closed when the authenticated subject differs from A', async () => {
    const request = {
      ...requestFor({ kind: 'bound', userId: USER_A }),
      bearerToken: tokenFor(USER_B),
    };
    fetchStatus.and.callFake(() =>
      Promise.resolve(Response.json({ ...STATUS_BODY, userId: USER_A })),
    );

    expectClosed(await admit(request, host));

    expect(fetchStatus.calls.count()).toBe(1);
    expectStatusRequest(request);
    expect(commitBinding.calls.count()).toBe(0);
  });

  it('does not probe or commit an already superseded attempt', async () => {
    currentAttempt = 2;

    expectClosed(await admit(requestFor({ kind: 'bound', userId: USER_A }), host));

    expect(fetchStatus.calls.count()).toBe(0);
    expect(commitBinding.calls.count()).toBe(0);
  });

  it('discards the older status response after a newer return using the same A bytes', async () => {
    const request = requestFor({ kind: 'bound', userId: USER_A });
    const late = defer<Response>();
    fetchStatus.and.returnValues(
      late.promise,
      Promise.resolve(Response.json(STATUS_BODY)),
    );

    const older = admit(request, host);
    await Promise.resolve();
    expect(fetchStatus.calls.count()).toBe(1);
    currentAttempt = 2;
    const newerRequest = { ...request, attemptId: 2 };
    const newer = admit(newerRequest, host);
    await Promise.resolve();
    expect(fetchStatus.calls.count()).toBe(2);
    if (fetchStatus.calls.count() !== 2) {
      late.resolve(Response.json(STATUS_BODY));
      await Promise.allSettled([older, newer]);
      return;
    }
    try {
      expectReady(await newer);
    } finally {
      late.resolve(Response.json(STATUS_BODY));
    }
    expectClosed(await older);

    expect(fetchStatus.calls.count()).toBe(2);
    expectStatusRequest(request);
    expectStatusRequest(newerRequest, 1);
    expectCommittedBinding(newerRequest);
  });

  it('discards status when the attempt is replaced while the body is being read', async () => {
    const request = requestFor({ kind: 'bound', userId: USER_A });
    const bodyRead = defer<undefined>();
    const body = defer<undefined>();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          bodyRead.resolve(undefined);
          await body.promise;
          controller.enqueue(new TextEncoder().encode(JSON.stringify(STATUS_BODY)));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const response = new Response(stream, {
      headers: [['Content-Type', 'application/json']],
    });
    fetchStatus.and.resolveTo(response);

    const admission = admit(request, host);
    const reachedBody = await Promise.race([
      bodyRead.promise.then(() => true),
      admission.then(() => false),
    ]);
    expect(reachedBody).toBeTrue();
    expect(commitBinding.calls.count()).toBe(0);
    currentAttempt = 2;
    body.resolve(undefined);

    expectClosed(await admission);
    expect(fetchStatus.calls.count()).toBe(1);
    expectStatusRequest(request);
    expect(commitBinding.calls.count()).toBe(0);
  });

  it('stays closed when durable completion fails after valid status', async () => {
    const request = requestFor({ kind: 'bound', userId: USER_A });
    commitBinding.and.rejectWith(new Error('Synthetic durable write failure'));

    expectClosed(await admit(request, host));

    expect(fetchStatus.calls.count()).toBe(1);
    expectStatusRequest(request);
    expectCommittedBinding(request);
  });

  it('does not report readiness when completion belongs to a superseded attempt', async () => {
    const request = requestFor({ kind: 'bound', userId: USER_A });
    const commitStarted = defer<undefined>();
    const durable = defer<undefined>();
    commitBinding.and.callFake(() => {
      commitStarted.resolve(undefined);
      return durable.promise;
    });

    const admission = admit(request, host);
    await Promise.race([commitStarted.promise, admission]);
    expectCommittedBinding(request);
    currentAttempt = 2;
    durable.resolve(undefined);

    expectClosed(await admission);
    expect(fetchStatus.calls.count()).toBe(1);
    expectStatusRequest(request);
  });
});
