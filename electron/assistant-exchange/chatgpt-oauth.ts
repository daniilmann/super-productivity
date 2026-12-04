import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { createServer } from 'node:http';

const AUTH_ORIGIN = 'https://auth.openai.com';
const TOKEN_ENDPOINT = `${AUTH_ORIGIN}/api/accounts/oauth/token`;
export const CHATGPT_RESOURCE = 'https://api.openai.com/v1';
const DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'resource.invoke',
  DIRECT_SCOPE,
];
const DYNAMIC_CLIENT = 'dynamic_agent_client';
const CALLBACK_PATH = '/auth/callback';

export interface ChatGptCredential {
  clientId: string;
  subject: string;
  label: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  idToken?: string;
}

interface Grant {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  idToken?: string;
}

type JsonObject = Record<string, unknown>;
export const readChatGptObject = (value: unknown): JsonObject => {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Invalid ChatGPT response');
  return value as JsonObject;
};
const nonempty = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;
const random = (): string => randomBytes(32).toString('base64url');

export class ChatGptGrantRejected extends Error {}

const readJson = async (url: string, init: RequestInit): Promise<JsonObject> => {
  const response = await fetch(url, { ...init, redirect: 'error' });
  if (!response.ok) {
    if (url === TOKEN_ENDPOINT && [400, 401, 403].includes(response.status))
      throw new ChatGptGrantRejected('ChatGPT authorization declined');
    throw new Error('ChatGPT request failed');
  }
  return readChatGptObject(await response.json());
};

const expiresAtFromSeconds = (seconds: number): number => {
  const millis = seconds * 1000;
  return Date.now() + millis;
};

const grant = async (
  parameters: Record<string, string>,
  signal: AbortSignal,
): Promise<Grant> => {
  const reply = await readJson(TOKEN_ENDPOINT, {
    method: 'POST',
    body: new URLSearchParams({ ...parameters, resource: CHATGPT_RESOURCE }),
    signal,
  });
  const { access_token, refresh_token, token_type, expires_in, id_token } = reply;
  const scope =
    reply.scope ?? (parameters.grant_type === 'refresh_token' ? DIRECT_SCOPE : undefined);
  const expiresAt =
    typeof expires_in === 'number' ? expiresAtFromSeconds(expires_in) : NaN;
  if (
    !nonempty(access_token) ||
    !nonempty(refresh_token) ||
    typeof token_type !== 'string' ||
    token_type.toLowerCase() !== 'bearer' ||
    typeof expires_in !== 'number' ||
    !Number.isFinite(expiresAt) ||
    expires_in <= 0 ||
    typeof scope !== 'string'
  )
    throw new Error('ChatGPT grant unavailable');
  if (!scope.split(/\s+/).includes(DIRECT_SCOPE))
    throw new ChatGptGrantRejected('ChatGPT plan access unavailable');
  return {
    accessToken: access_token,
    refreshToken: refresh_token,
    expiresAt,
    idToken: nonempty(id_token) ? id_token : undefined,
  };
};

const identityKey = async (
  kid: string,
  signal: AbortSignal,
): Promise<JsonObject | undefined> => {
  const discovery = await readJson(`${AUTH_ORIGIN}/.well-known/openid-configuration`, {
    signal,
  });
  if (discovery.issuer !== AUTH_ORIGIN || !nonempty(discovery.jwks_uri))
    throw new Error('Invalid ChatGPT issuer');
  const keyUrl = new URL(discovery.jwks_uri);
  if (keyUrl.origin !== AUTH_ORIGIN || keyUrl.username || keyUrl.password || keyUrl.hash)
    throw new Error('Invalid ChatGPT key origin');
  const { keys } = await readJson(keyUrl.href, { signal });
  const candidates: unknown[] = Array.isArray(keys) ? keys : [];
  return candidates
    .map(readChatGptObject)
    .find((key) => key.kid === kid && key.kty === 'RSA');
};

const identity = async (
  token: string,
  clientId: string,
  signal: AbortSignal,
  nonce?: string,
): Promise<Pick<ChatGptCredential, 'subject' | 'label'>> => {
  const segments = token.split('.');
  const [header, payload, signature] = segments;
  if (segments.length !== 3 || !header || !payload || !signature)
    throw new Error('Invalid ChatGPT identity');
  const decode = (segment: string): JsonObject =>
    readChatGptObject(JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')));
  const { alg, kid } = decode(header);
  const claims = decode(payload);
  const { iss, exp, aud, azp, sub, email, name } = claims;
  const audience = Array.isArray(aud) ? aud : [aud];
  if (
    alg !== 'RS256' ||
    !nonempty(kid) ||
    iss !== AUTH_ORIGIN ||
    typeof exp !== 'number' ||
    !Number.isFinite(exp) ||
    exp * 1000 <= Date.now() ||
    !audience.includes(clientId) ||
    ((audience.length > 1 || azp !== undefined) && azp !== clientId) ||
    !nonempty(sub) ||
    (nonce !== undefined && claims.nonce !== nonce)
  )
    throw new Error('Invalid ChatGPT identity');

  const jwk = await identityKey(kid, signal);
  if (
    !jwk ||
    !nonempty(jwk.n) ||
    !nonempty(jwk.e) ||
    !verify(
      'RSA-SHA256',
      Buffer.from(`${header}.${payload}`),
      createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' }),
      Buffer.from(signature, 'base64url'),
    )
  )
    throw new Error('Unverified ChatGPT identity');
  return {
    subject: sub,
    label: (nonempty(email) ? email : nonempty(name) ? name : sub).slice(0, 254),
  };
};

interface Callback {
  code: string;
  clientId: string;
}

interface OAuthListener {
  redirect: string;
  result: Promise<Callback>;
  close: () => void;
}

const listen = async (
  state: string,
  savedClient: string | undefined,
  signal: AbortSignal,
): Promise<OAuthListener> => {
  signal.throwIfAborted();
  let resolveCallback!: (value: Callback) => void;
  let rejectCallback!: (reason: unknown) => void;
  const result = new Promise<Callback>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  // The listener can reject before the browser opener settles.
  void result.catch(() => undefined);
  let consumed = false;
  const server = createServer((request, response) => {
    const url = new URL(
      `http://127.0.0.1${request.url?.startsWith('/') ? request.url : '/'}`,
    );
    if (
      request.method !== 'GET' ||
      url.pathname !== CALLBACK_PATH ||
      url.searchParams.getAll('state').length !== 1 ||
      url.searchParams.get('state') !== state ||
      consumed
    ) {
      response.writeHead(400).end('Invalid ChatGPT authorization callback.');
      return;
    }
    consumed = true;
    const code = url.searchParams.get('code');
    const clientId = url.searchParams.get('client_id') ?? savedClient;
    const accepted =
      !url.searchParams.has('error') &&
      code &&
      clientId &&
      clientId !== DYNAMIC_CLIENT &&
      /^[a-zA-Z0-9_-]{1,200}$/.test(clientId) &&
      (!savedClient || clientId === savedClient);
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response
      .writeHead(accepted ? 200 : 400)
      .end(
        accepted
          ? 'Authorization received. Return to SP Telos.'
          : 'Authorization cancelled.',
      );
    if (accepted) resolveCallback({ code, clientId });
    else rejectCallback(new Error('ChatGPT authorization declined'));
  });
  const abort = (): void => {
    rejectCallback(signal.reason);
  };
  signal.addEventListener('abort', abort, { once: true });
  const close = (): void => {
    signal.removeEventListener('abort', abort);
    server.close();
  };
  try {
    await new Promise<void>((resolve, reject) =>
      server.once('error', reject).listen(0, '127.0.0.1', resolve),
    );
    signal.throwIfAborted();
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('ChatGPT callback unavailable');
    return {
      redirect: `http://127.0.0.1:${String(address.port)}${CALLBACK_PATH}`,
      result,
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
};

export const signInChatGpt = async ({
  registration,
  hostId,
  open,
  signal,
}: {
  registration?: Pick<ChatGptCredential, 'clientId' | 'subject' | 'idToken'>;
  hostId: string;
  open: (url: string) => Promise<void>;
  signal: AbortSignal;
}): Promise<ChatGptCredential> => {
  const clientId = registration?.clientId;
  const state = random();
  const nonce = random();
  const verifier = random();
  const callback = await listen(state, clientId, signal);
  try {
    const authorize = new URL('/api/accounts/authorize', AUTH_ORIGIN);
    authorize.search = new URLSearchParams({
      client_id: clientId ?? DYNAMIC_CLIENT,
      ...(!clientId && { agent_name_hint: 'SP Telos' }),
      ...(registration?.idToken && { id_token_hint: registration.idToken }),
      response_type: 'code',
      redirect_uri: callback.redirect,
      scope: SCOPES.join(' '),
      resource: CHATGPT_RESOURCE,
      ext_agent_host_id: hostId,
      state,
      nonce,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString();
    await open(authorize.href);
    const authorized = await callback.result;
    const { idToken, ...tokens } = await grant(
      {
        grant_type: 'authorization_code',
        client_id: authorized.clientId,
        code: authorized.code,
        code_verifier: verifier,
        redirect_uri: callback.redirect,
      },
      signal,
    );
    if (!idToken) throw new Error('ChatGPT identity unavailable');
    const confirmed = await identity(idToken, authorized.clientId, signal, nonce);
    if (registration && confirmed.subject !== registration.subject)
      throw new ChatGptGrantRejected('ChatGPT account changed');
    return {
      clientId: authorized.clientId,
      ...tokens,
      ...confirmed,
      idToken,
    };
  } finally {
    callback.close();
  }
};

export const refreshChatGpt = async (
  current: ChatGptCredential,
  signal: AbortSignal,
): Promise<ChatGptCredential> => {
  const { idToken, ...tokens } = await grant(
    {
      grant_type: 'refresh_token',
      client_id: current.clientId,
      refresh_token: current.refreshToken,
    },
    signal,
  );
  if (
    idToken &&
    (await identity(idToken, current.clientId, signal)).subject !== current.subject
  )
    throw new ChatGptGrantRejected('ChatGPT account changed');
  return { ...current, ...tokens, idToken: idToken ?? current.idToken };
};
