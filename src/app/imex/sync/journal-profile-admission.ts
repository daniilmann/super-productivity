import { SuperSyncStatusResponseSchema } from '@sp/shared-schema/supersync-http-contract';
import { isTransientNetworkError } from '@sp/sync-providers/http';
import { APP_WEB_FETCH } from '../../op-log/sync-providers/platform/app-web-fetch';
import type { JournalCredential } from './web-journal-profile';
import type { JournalArea } from './web-journal-profile-store';

export interface AdmissionRequest {
  readonly attemptId: number;
  readonly endpoint: string;
  readonly bearerToken: string;
  readonly area: Readonly<{
    id: string;
    trustedEndpoint: string;
    provenance: Readonly<
      | { kind: 'clean' | 'reviewed' }
      | { kind: 'bound'; userId: number }
      | { kind: 'unknown' }
    >;
  }>;
}

export interface VerifiedBinding {
  readonly attemptId: number;
  readonly areaId: string;
  readonly endpoint: string;
  readonly userId: number;
}

export interface AdmissionHost {
  /** Each replacement gets a new ID, including retries with identical credentials. */
  isCurrent(attemptId: number): boolean;

  /**
   * Use the host's original candidate for this attempt. Check its ID at the durable
   * transition, serialized with replacement. Resolve only after the complete
   * transition is durable. Reject stale or partial transitions and keep exchange closed.
   */
  commitBinding(binding: VerifiedBinding): Promise<void>;
  onNetworkFailure?(): void;
}

export type AdmissionResult =
  | { status: 'closed' }
  | { status: 'ready'; areaId: string; generation: string };

export const journalAdmissionRequest = (
  attemptId: number,
  area: JournalArea,
  credential: JournalCredential,
  reviewed = false,
): AdmissionRequest => ({
  ...credential,
  attemptId,
  area: {
    id: area.id,
    trustedEndpoint: area.endpoint ?? '',
    provenance:
      area.subject !== null
        ? { kind: 'bound', userId: area.subject }
        : { kind: reviewed ? 'reviewed' : area.clean ? 'clean' : 'unknown' },
  },
});

const CLOSED = Object.freeze({ status: 'closed' } as const);

const statusUrlFor = (endpoint: string): string | undefined => {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;

  const base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  return endpoint === base ? `${base}/api/sync/status` : undefined;
};

const readSubject = (token: string): number | undefined => {
  const parts = token.split('.');
  const payload = parts[1];
  if (parts.length !== 3 || !payload || !/^[A-Za-z0-9_-]+$/.test(payload))
    return undefined;

  const binary = atob(payload.replaceAll('-', '+').replaceAll('_', '/'));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const claims: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes),
  );
  if (typeof claims !== 'object' || claims === null || !('userId' in claims))
    return undefined;

  const { userId } = claims;
  return typeof userId === 'number' && Number.isSafeInteger(userId) && userId > 0
    ? userId
    : undefined;
};

export const admitJournalProfile = async (
  request: AdmissionRequest,
  host: AdmissionHost,
): Promise<AdmissionResult> => {
  try {
    // Take the candidate and pinned identity by value before any async work.
    const { attemptId, endpoint, bearerToken, area } = request;
    const { id: areaId, trustedEndpoint, provenance } = area;
    const { kind } = provenance;
    const boundSubject = provenance.kind === 'bound' ? provenance.userId : undefined;
    const isCurrent = host.isCurrent.bind(host);
    const commitBinding = host.commitBinding.bind(host);

    if (endpoint !== trustedEndpoint) return CLOSED;
    const statusUrl = statusUrlFor(trustedEndpoint);
    // Accept one Bearer credential so the server cannot authenticate only a prefix.
    const hasInvalidBearerBytes = /[^A-Za-z0-9._~+/=-]/.test(bearerToken);
    if (!statusUrl || !bearerToken || hasInvalidBearerBytes || !isCurrent(attemptId)) {
      return CLOSED;
    }
    const headers = new Headers();
    headers.set('Authorization', `Bearer ${bearerToken}`);

    const handleNetworkFailure = (error: unknown): undefined => {
      if (
        !(error instanceof SyntaxError) &&
        isCurrent(attemptId) &&
        ((!navigator.onLine && error instanceof TypeError) ||
          isTransientNetworkError(error))
      ) {
        host.onNetworkFailure?.();
      }
      return undefined;
    };
    const response = await APP_WEB_FETCH()(statusUrl, {
      method: 'GET',
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      headers,
    }).catch(handleNetworkFailure);
    if (!isCurrent(attemptId) || !response?.ok || response.redirected) return CLOSED;

    const body: unknown = await response.json().catch(handleNetworkFailure);
    if (!isCurrent(attemptId) || !SuperSyncStatusResponseSchema.safeParse(body).success) {
      return CLOSED;
    }

    // The authenticated status response attests the exact Bearer used above.
    const userId = readSubject(bearerToken);
    const hasProvenance =
      kind === 'clean' ||
      kind === 'reviewed' ||
      (kind === 'bound' && userId === boundSubject);
    if (userId === undefined || !hasProvenance || !isCurrent(attemptId)) return CLOSED;

    await commitBinding(
      Object.freeze({ attemptId, areaId, endpoint: trustedEndpoint, userId }),
    );
    if (!isCurrent(attemptId)) return CLOSED;

    const generation = crypto.getRandomValues(new Uint32Array(4)).join('-');
    return { status: 'ready', areaId, generation };
  } catch {
    return CLOSED;
  }
};
