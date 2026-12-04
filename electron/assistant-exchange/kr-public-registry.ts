import { createPublicKey } from 'node:crypto';
import type {
  KrReadAuthorityCapture,
  KrReadbackLine,
  KrSnapshotAnchor,
} from '../../src/app/plugins/assistant-kr-readback-ports';
import { hasOnlyFields } from './dialogue-response';
import { jcs, sha256 } from './kr-format';
import type { KrLine } from './kr-host-protocol';
import { captureKrReadAuthority } from './kr-read-authority';

export interface KrRegistrySigner {
  readonly scope: KrLine;
  readonly signerId: string;
  readonly publicKeySpki: string;
  readonly trust:
    | { readonly state: 'active'; readonly from: number; readonly until: number }
    | { readonly state: 'closed'; readonly outcomeDigests: readonly string[] };
}

export interface KrPublicRegistry {
  readonly revision: string;
  readonly line: KrReadbackLine;
  readonly until: number;
  readonly signers: readonly KrRegistrySigner[];
  readonly initial: KrSnapshotAnchor;
}

export interface KrPublicProfile {
  readonly format: 1;
  readonly profileId: string;
  readonly registry: KrPublicRegistry;
}

// Leave space in the existing Keychain item for the local record envelope.
export const MAX_KR_PUBLIC_PROFILE_BYTES = 10 * 1024;
const digest = /^[a-f0-9]{64}$/;
const id = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(value);
const natural = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const time = (value: unknown): value is number => natural(value) && value <= 8.64e15;
const lineFields = ['lineId', 'httpsOrigin', 'accountId'] as const;

const isLine = (value: unknown): value is KrReadbackLine => {
  return (
    hasOnlyFields(value, lineFields) &&
    id(value.lineId) &&
    id(value.accountId) &&
    typeof value.httpsOrigin === 'string' &&
    value.httpsOrigin.length <= 253 &&
    URL.canParse(value.httpsOrigin) &&
    new URL(value.httpsOrigin).protocol === 'https:' &&
    new URL(value.httpsOrigin).origin === value.httpsOrigin
  );
};

export const fingerprintKrPublicKey = (publicKeySpki: string): string =>
  sha256(Buffer.from(publicKeySpki, 'base64'));

const isEd25519 = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length !== 60) return false;
  try {
    const key = createPublicKey({
      key: Buffer.from(value, 'base64'),
      type: 'spki',
      format: 'der',
    });
    return (
      key.asymmetricKeyType === 'ed25519' &&
      key.export({ type: 'spki', format: 'der' }).toString('base64') === value
    );
  } catch {
    return false;
  }
};

const isSigner = (value: unknown, line: KrReadbackLine): value is KrRegistrySigner => {
  if (
    !hasOnlyFields(value, ['scope', 'signerId', 'publicKeySpki', 'trust']) ||
    !id(value.signerId) ||
    !isEd25519(value.publicKeySpki) ||
    !hasOnlyFields(value.scope, [...lineFields, 'profileId', 'generation']) ||
    !lineFields.every(
      (field) => (value.scope as Record<string, unknown>)[field] === line[field],
    ) ||
    !id(value.scope.profileId) ||
    !natural(value.scope.generation)
  ) {
    return false;
  }
  const { trust } = value;
  if (hasOnlyFields(trust, ['state', 'from', 'until'])) {
    return (
      trust.state === 'active' &&
      time(trust.from) &&
      time(trust.until) &&
      trust.from < trust.until
    );
  }
  return (
    hasOnlyFields(trust, ['state', 'outcomeDigests']) &&
    trust.state === 'closed' &&
    Array.isArray(trust.outcomeDigests) &&
    trust.outcomeDigests.every(
      (item: unknown) => typeof item === 'string' && digest.test(item),
    ) &&
    new Set(trust.outcomeDigests).size === trust.outcomeDigests.length
  );
};

export const captureKrPublicProfile = ({
  profileId,
  registry,
}: KrPublicProfile): KrReadAuthorityCapture | undefined => {
  const local = registry.signers.find(
    ({ scope, trust }) => scope.profileId === profileId && trust.state === 'active',
  );
  if (
    !local ||
    registry.signers.some(
      ({ trust }) =>
        trust.state === 'active' &&
        (Date.now() < trust.from || Date.now() >= trust.until),
    )
  )
    return undefined;
  return captureKrReadAuthority(local.scope, () => ({
    scope: local.scope,
    registryRevision: registry.revision,
    until: registry.until,
    initial: { kind: 'clean-pairing', anchor: registry.initial },
  }));
};

/** The owner file is canonical JSON with an optional final LF. */
export const readKrPublicProfile = (bytes: string): KrPublicProfile | undefined => {
  if (Buffer.byteLength(bytes) > MAX_KR_PUBLIC_PROFILE_BYTES) return undefined;
  try {
    const file: unknown = JSON.parse(bytes);
    if (
      !hasOnlyFields(file, ['format', 'profileId', 'registry']) ||
      file.format !== 1 ||
      !id(file.profileId)
    )
      return undefined;
    const { registry } = file;
    if (
      !hasOnlyFields(registry, ['revision', 'line', 'until', 'signers', 'initial']) ||
      !id(registry.revision) ||
      !isLine(registry.line) ||
      !time(registry.until) ||
      !Array.isArray(registry.signers) ||
      !hasOnlyFields(registry.initial, ['format', 'line', 'source', 'stockDigest']) ||
      !hasOnlyFields(registry.initial.source, ['serverSeq', 'opId', 'wireDigest'])
    )
      return undefined;
    const line = registry.line;
    if (!registry.signers.every((item: unknown) => isSigner(item, line)))
      return undefined;
    const signers: KrRegistrySigner[] = registry.signers;
    const active = signers.filter(({ trust }) => trust.state === 'active');
    if (
      active.length !== 2 ||
      new Set(active.map(({ scope }) => scope.profileId)).size !== 2 ||
      new Set(active.map(({ publicKeySpki }) => publicKeySpki)).size !== 2 ||
      !active.some(({ scope }) => scope.profileId === file.profileId) ||
      new Set(signers.map(({ scope }) => jcs([scope.profileId, scope.generation])))
        .size !== signers.length ||
      signers.some(({ scope, trust }) =>
        trust.state === 'active'
          ? trust.until < (registry.until as number)
          : active.some(
              ({ scope: current }) =>
                current.profileId === scope.profileId &&
                current.generation <= scope.generation,
            ),
      ) ||
      (bytes !== jcs(file) && bytes !== jcs(file) + '\n')
    )
      return undefined;

    // The positional anchor is validated independently of the current admission time.
    const decoded = file as unknown as KrPublicProfile;
    const { initial } = decoded.registry;
    const local = active.find(({ scope }) => scope.profileId === decoded.profileId);
    if (!local) return undefined;
    const anchor = captureKrReadAuthority(
      local.scope,
      () => ({
        scope: local.scope,
        registryRevision: decoded.registry.revision,
        until: decoded.registry.until,
        initial: { kind: 'clean-pairing', anchor: initial },
      }),
      0,
    );
    return anchor ? decoded : undefined;
  } catch {
    return undefined;
  }
};
