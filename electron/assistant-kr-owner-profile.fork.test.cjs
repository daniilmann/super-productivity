const assert = require('node:assert/strict');
const { generateKeyPairSync, randomUUID } = require('node:crypto');
const { test } = require('node:test');

require('ts-node').register({ transpileOnly: true, preferTsExts: true });

const { jcs, sha256 } = require('./assistant-exchange/kr-format.ts');
const { createKrOwnerProfile } = require('./assistant-exchange/kr-profile.ts');
const { readKrPublicProfile } = require('./assistant-exchange/kr-public-registry.ts');

const createPresence = () => {
  const entries = new Map();
  return {
    read(account) {
      const bytes = entries.get(account);
      return bytes && Buffer.from(bytes);
    },
    async save(account, bytes, signal, recheck) {
      if (signal.aborted || !(await recheck()) || signal.aborted) return false;
      entries.set(account, Buffer.from(bytes));
      return true;
    },
  };
};

const openOwner = (presence) => {
  const owner = createKrOwnerProfile(presence);
  owner.refresh();
  return owner;
};

const activeSigner = (scope, from, until) => ({
  scope,
  signerId: `${scope.profileId}-key-${scope.generation}`,
  publicKeySpki: generateKeyPairSync('ed25519')
    .publicKey.export({ type: 'spki', format: 'der' })
    .toString('base64'),
  trust: { state: 'active', from, until },
});

const publicProfile = () => {
  const line = {
    lineId: 'synthetic-line',
    httpsOrigin: 'https://fixture.invalid',
    accountId: '42',
  };
  const source = { serverSeq: 1, opId: randomUUID(), wireDigest: sha256('test wire') };
  const from = Date.now() - 3_000;
  const until = from + 720_000;
  return {
    format: 1,
    profileId: 'a',
    registry: {
      line,
      revision: randomUUID(),
      until,
      initial: {
        format: 1,
        line,
        source,
        stockDigest: sha256(jcs(['planner.assistant-kr.stock.v1', line, source, []])),
      },
      signers: ['a', 'b'].map((profileId) =>
        activeSigner({ ...line, profileId, generation: 1 }, from, until),
      ),
    },
  };
};

const nextRevision = (profile) => {
  const next = structuredClone(profile);
  next.registry.revision = randomUUID();
  return next;
};

const rotate = (profile, profileIds) => {
  const next = nextRevision(profile);
  for (const profileId of profileIds) {
    const signer = next.registry.signers.find(
      ({ scope, trust }) => scope.profileId === profileId && trust.state === 'active',
    );
    const { from, until } = signer.trust;
    signer.trust = {
      state: 'closed',
      outcomeDigests: [
        sha256(`${profileId}: earlier outcome`),
        sha256(`${profileId}: later outcome`),
      ],
    };
    const scope = { ...signer.scope, generation: signer.scope.generation + 1 };
    next.registry.signers.push(activeSigner(scope, from, until));
  }
  return next;
};

const accept = async (owner, profile, checkStock = async () => true) => {
  const decoded = readKrPublicProfile(jcs(profile));
  assert.deepEqual(decoded, profile, 'the candidate is valid canonical public JSON');
  return owner.accept(decoded, new AbortController().signal, checkStock);
};

const withClosedHistory = async () => {
  const presence = createPresence();
  const owner = openOwner(presence);
  const first = publicProfile();
  const closed = rotate(first, ['a']);
  assert.equal(await accept(owner, first), true);
  assert.equal(await accept(owner, closed), true);
  assert.deepEqual(owner.getKrRegistry(), closed.registry);
  return { presence, owner, closed };
};

for (const [omission, omit] of [
  ['the closed signer', (signers) => signers.shift()],
  ['one closed outcome digest', (signers) => signers[0].trust.outcomeDigests.pop()],
]) {
  test(`rejects a same-line revision missing ${omission} and retains the admitted registry`, async () => {
    const { presence, owner, closed } = await withClosedHistory();
    const incomplete = nextRevision(closed);
    omit(incomplete.registry.signers);

    assert.equal(await accept(owner, incomplete), false);
    assert.deepEqual(owner.getKrRegistry(), closed.registry);
    assert.deepEqual(openOwner(presence).getKrRegistry(), closed.registry);
  });
}

test('accepts a same-line revision with the same closed digests in a different order', async () => {
  const { presence, owner, closed } = await withClosedHistory();
  const reordered = nextRevision(closed);
  reordered.registry.signers[0].trust.outcomeDigests.reverse();
  reordered.registry.signers.reverse();

  assert.equal(await accept(owner, reordered), true);
  assert.deepEqual(openOwner(presence).getKrRegistry(), reordered.registry);
});

test('rejects new digests in a closed generation even when its digest count stays the same', async () => {
  const { presence, owner, closed } = await withClosedHistory();
  const unadmitted = sha256('unadmitted outcome');
  const expanded = nextRevision(closed);
  expanded.registry.signers[0].trust.outcomeDigests.push(unadmitted);
  assert.equal(await accept(owner, expanded), false);

  const substituted = nextRevision(closed);
  substituted.registry.signers[0].trust.outcomeDigests[0] = unadmitted;
  assert.equal(await accept(owner, substituted), false);
  assert.deepEqual(openOwner(presence).getKrRegistry(), closed.registry);
});

test('persists revocation and requires new generations and a fresh stock check to readmit', async () => {
  const { presence, owner, closed } = await withClosedHistory();
  assert.equal(await owner.revoke(new AbortController().signal), true);
  assert.equal(owner.getKrReadAuthority(), undefined);

  const reopened = openOwner(presence);
  assert.equal(reopened.hasAdmission(), false);
  assert.equal(await accept(reopened, closed), false);
  assert.equal(await accept(reopened, nextRevision(closed)), false);
  assert.equal(await accept(reopened, rotate(closed, ['a'])), false);

  const renewed = rotate(closed, ['a', 'b']);
  assert.equal(await accept(reopened, renewed, async () => false), false);
  assert.equal(reopened.getKrRegistry(), undefined);
  assert.equal(await accept(reopened, renewed), true);
  assert.equal(reopened.getActiveScope()?.generation, 3);
  assert.deepEqual(openOwner(presence).getKrRegistry(), renewed.registry);
});
