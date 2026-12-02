import { generateKeyPairSync, randomUUID } from 'node:crypto';
import type { KrReadAuthorityCapture } from '../../src/app/plugins/assistant-kr-readback-ports';
import { hasOnlyFields } from './dialogue-response';
import { jcs, sha256 } from './kr-format';
import type { AssistantProfilePort } from './plugin-loader';
import {
  captureKrPublicProfile,
  fingerprintKrPublicKey,
  readKrPublicProfile,
} from './kr-public-registry';
import type { KrPublicProfile, KrRegistrySigner } from './kr-public-registry';

export interface KrProfilePresencePort {
  read(account: string): Buffer | undefined;
  save(
    account: string,
    bytes: Buffer,
    signal: AbortSignal,
    recheck: () => Promise<boolean>,
  ): Promise<boolean>;
}

export interface KrProfilePublicKey {
  readonly signerId: string;
  readonly publicKeySpki: string;
  readonly fingerprint: string;
}

export const krKeychainAccount = (publicKeySpki: string): string =>
  sha256(jcs(['planner-kr-local-signer-v1', fingerprintKrPublicKey(publicKeySpki)]));

const KEYCHAIN_ITEM_LIMIT = 12 * 1024;
const PROFILE_ACCOUNT = sha256('planner-kr-owner-public-registry-v1');

interface StoredProfile {
  readonly registryWitness: KrPublicProfile | null;
  readonly admissionActive: boolean;
  readonly retired: readonly string[];
}

const scopeId = ({ scope }: KrRegistrySigner): string => sha256(jcs(scope));

const canAdmit = (candidate: KrPublicProfile, previous: StoredProfile): boolean => {
  const active = candidate.registry.signers.filter(
    ({ trust }) => trust.state === 'active',
  );
  if (active.some((signer) => previous.retired.includes(scopeId(signer)))) return false;
  const old = previous.registryWitness?.registry;
  const known = new Set(old?.signers.map(scopeId));
  if (
    candidate.registry.signers.some(
      (signer) =>
        previous.retired.includes(scopeId(signer)) && !known.has(scopeId(signer)),
    )
  )
    return false;
  if (!old) return true;
  if (old.revision === candidate.registry.revision)
    return previous.admissionActive && jcs(previous.registryWitness) === jcs(candidate);
  const sameLine = jcs(old.line) === jcs(candidate.registry.line);
  if (!sameLine) return old.line.lineId !== candidate.registry.line.lineId;
  if (jcs(old.initial) !== jcs(candidate.registry.initial)) return false;
  return old.signers.every((signer) => {
    const replacement = candidate.registry.signers.find(
      (entry) => scopeId(entry) === scopeId(signer),
    );
    if (
      replacement &&
      (replacement.signerId !== signer.signerId ||
        replacement.publicKeySpki !== signer.publicKeySpki)
    )
      return false;
    if (signer.trust.state === 'active') {
      return active.every(
        ({ scope }) =>
          scope.profileId !== signer.scope.profileId ||
          scope.generation >= signer.scope.generation,
      );
    }
    if (replacement?.trust.state !== 'closed') return false;
    const previousDigests = signer.trust.outcomeDigests;
    const replacementDigests = new Set(replacement.trust.outcomeDigests);
    return (
      replacementDigests.size === previousDigests.length &&
      previousDigests.every((digest) => replacementDigests.has(digest))
    );
  });
};

const nextRecord = (
  admitted: KrPublicProfile | null,
  previous: StoredProfile,
): StoredProfile => {
  const active = new Set(
    admitted?.registry.signers
      .filter(({ trust }) => trust.state === 'active')
      .map(scopeId),
  );
  const retired = new Set(previous.retired);
  for (const signer of previous.registryWitness?.registry.signers ?? []) {
    const id = scopeId(signer);
    if (!active.has(id)) retired.add(id);
  }
  for (const signer of admitted?.registry.signers ?? []) {
    if (signer.trust.state === 'closed') retired.add(scopeId(signer));
  }
  return {
    registryWitness: admitted ?? previous.registryWitness,
    admissionActive: admitted !== null,
    retired: [...retired].sort(),
  };
};

const readStoredProfile = (bytes?: Buffer): StoredProfile | undefined => {
  if (!bytes) return { registryWitness: null, admissionActive: false, retired: [] };
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    const record = hasOnlyFields(value, ['admitted', 'retired'])
      ? {
          registryWitness: value.admitted,
          admissionActive: value.admitted !== null,
          retired: value.retired,
        }
      : value;
    if (
      !hasOnlyFields(record, ['registryWitness', 'admissionActive', 'retired']) ||
      typeof record.admissionActive !== 'boolean' ||
      !Array.isArray(record.retired) ||
      !record.retired.every(
        (item: unknown) => typeof item === 'string' && /^[0-9a-f]{64}$/.test(item),
      )
    )
      return undefined;
    const registryWitness =
      record.registryWitness === null
        ? null
        : readKrPublicProfile(jcs(record.registryWitness));
    if (registryWitness === undefined || (record.admissionActive && !registryWitness))
      return undefined;
    return {
      registryWitness,
      admissionActive: record.admissionActive,
      retired: record.retired,
    };
  } catch {
    return undefined;
  } finally {
    bytes.fill(0);
  }
};

export interface KrOwnerProfile extends AssistantProfilePort {
  refresh(): void;
  hasAdmission(): boolean;
  canAccept(candidate: KrPublicProfile): boolean;
  accept(
    candidate: KrPublicProfile,
    signal: AbortSignal,
    checkStock: (authority: KrReadAuthorityCapture) => Promise<boolean>,
  ): Promise<boolean>;
  revoke(signal: AbortSignal): Promise<boolean>;
  createKey(signal: AbortSignal): Promise<KrProfilePublicKey | undefined>;
}

export const createKrOwnerProfile = (presence: KrProfilePresencePort): KrOwnerProfile => {
  let stored: StoredProfile | undefined;
  let storedBytes: string | undefined;
  const listeners = new Set<() => void>();
  let inProgress = false;

  const replace = (next: StoredProfile | undefined): void => {
    const nextBytes = next && jcs(next);
    if (nextBytes === storedBytes) return;
    stored = next;
    storedBytes = nextBytes;
    for (const invalidate of listeners) invalidate();
  };
  const refresh = (): void => {
    try {
      replace(readStoredProfile(presence.read(PROFILE_ACCOUNT)));
    } catch {
      replace(undefined);
    }
  };

  const admitted = (): KrPublicProfile | undefined =>
    stored?.admissionActive ? (stored.registryWitness ?? undefined) : undefined;
  const current = (): KrReadAuthorityCapture | undefined => {
    const profile = admitted();
    return profile && captureKrPublicProfile(profile);
  };
  const save = async (
    record: StoredProfile,
    signal: AbortSignal,
    recheck: () => Promise<boolean>,
  ): Promise<boolean> => {
    const isLive = (): boolean => !signal.aborted;
    if (inProgress || !isLive()) return false;
    const before = storedBytes;
    const bytes = Buffer.from(jcs(record));
    if (bytes.length > KEYCHAIN_ITEM_LIMIT) return false;
    inProgress = true;
    try {
      const confirmed = await presence.save(PROFILE_ACCOUNT, bytes, signal, async () => {
        if (!isLive() || !(await recheck())) return false;
        refresh();
        return isLive() && before === storedBytes;
      });
      if (confirmed) refresh();
      return confirmed && storedBytes === bytes.toString('utf8');
    } finally {
      bytes.fill(0);
      inProgress = false;
    }
  };

  return {
    refresh,
    getActiveScope: () => current()?.scope,
    getKrReadAuthority: current,
    getKrRegistry: () => {
      const registry = current() && admitted()?.registry;
      return registry && structuredClone(registry);
    },
    getKrBinding: () => {
      const authority = current();
      const signer = admitted()?.registry.signers.find(
        ({ scope, trust }) =>
          trust.state === 'active' && scope.profileId === authority?.scope.profileId,
      );
      return (
        signer && {
          line: { ...signer.scope },
          signerId: signer.signerId,
          publicKeySpki: signer.publicKeySpki,
        }
      );
    },
    onScopeChanged: (invalidate) => {
      listeners.add(invalidate);
      return () => listeners.delete(invalidate);
    },
    hasAdmission: () => !!admitted(),
    canAccept: (candidate) =>
      !!stored && !!captureKrPublicProfile(candidate) && canAdmit(candidate, stored),
    accept: async (candidate, signal, checkStock) => {
      const exact = readKrPublicProfile(jcs(candidate));
      const authority = exact && captureKrPublicProfile(exact);
      if (!exact || !authority || !stored || !canAdmit(exact, stored)) return false;
      return save(
        nextRecord(exact, stored),
        signal,
        async () => (await checkStock(authority)) && !!captureKrPublicProfile(exact),
      );
    },
    revoke: (signal) =>
      stored?.admissionActive
        ? save(nextRecord(null, stored), signal, () => Promise.resolve(true))
        : Promise.resolve(false),
    createKey: async (signal) => {
      if (inProgress || signal.aborted) return undefined;
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const publicKeySpki = publicKey
        .export({ type: 'spki', format: 'der' })
        .toString('base64');
      const bytes = privateKey.export({ type: 'pkcs8', format: 'der' });
      inProgress = true;
      try {
        return (await presence.save(krKeychainAccount(publicKeySpki), bytes, signal, () =>
          Promise.resolve(!signal.aborted),
        ))
          ? {
              signerId: randomUUID(),
              publicKeySpki,
              fingerprint: fingerprintKrPublicKey(publicKeySpki),
            }
          : undefined;
      } finally {
        bytes.fill(0);
        inProgress = false;
      }
    },
  };
};
