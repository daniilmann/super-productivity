const assert = require('node:assert/strict');
const test = require('node:test');

require('ts-node').register({ transpileOnly: true, preferTsExts: true });

const {
  createAssistantConsentBroker,
} = require('./assistant-exchange/consent-broker.ts');

for (const revokeAfterPost of [false, true]) {
  test(`revocation ${revokeAfterPost ? 'after' : 'before'} POST starts`, async () => {
    const senderFrame = {};
    let surface = {
      senderFrame,
      documentSessionId: 'original',
      profileId: 'test',
      generation: 1,
    };
    const reachedBoundary = Promise.withResolvers();
    const releaseBoundary = Promise.withResolvers();
    let posts = 0;
    const broker = createAssistantConsentBroker({
      getLiveSurface: () => surface,
      getRecipient: () => ({
        providerId: 'synthetic',
        model: 'synthetic',
        url: 'https://assistant.invalid/turns',
        method: 'POST',
      }),
      serializeTurn: JSON.stringify,
      readCredential: async () => {
        if (!revokeAfterPost) {
          reachedBoundary.resolve();
          await releaseBoundary.promise;
        }
        return 'synthetic';
      },
      post: async () => {
        posts++;
        reachedBoundary.resolve();
        await releaseBoundary.promise;
      },
    });

    const { bindingId } = broker.createPreview(senderFrame, 'synthetic turn');
    const send = broker.send(senderFrame, bindingId);
    await reachedBoundary.promise;
    assert.equal(posts, Number(revokeAfterPost));
    surface = { ...surface, documentSessionId: 'replacement', generation: 2 };
    releaseBoundary.resolve();

    assert.deepEqual(await send, { status: revokeAfterPost ? 'unknown' : 'denied' });
    assert.deepEqual(broker.getStatus(senderFrame, bindingId), { status: 'denied' });
    assert.deepEqual(await broker.send(senderFrame, bindingId), { status: 'denied' });
    assert.equal(posts, Number(revokeAfterPost));
  });
}
