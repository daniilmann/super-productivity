const { appendFileSync, writeFileSync } = require('node:fs');

const recipient = Object.freeze({
  providerId: 'synthetic-provider',
  model: 'synthetic-model',
  url: 'https://assistant.invalid/turns',
  method: 'POST',
});

// Used by the isolated candidate's composition root at the broker's existing
// recipient, credential-read and transport dependency boundaries.
const createTestPorts = (transcriptPath) => {
  const credential = 'synthetic-credential';
  writeFileSync(`${transcriptPath}.ready`, 'ready\n');
  return {
    getRecipient: () => recipient,
    readCredential: async () => credential,
    post: async ({ recipient: destination, body }, suppliedCredential) => {
      const isBytes = body instanceof Uint8Array;
      const syntheticCredential = suppliedCredential === credential;
      const request = {
        recipient: destination,
        bodyBase64: isBytes ? Buffer.from(body).toString('base64') : null,
        syntheticCredential,
      };
      appendFileSync(transcriptPath, `${JSON.stringify(request)}\n`);
      if (!isBytes || !syntheticCredential) {
        throw new Error(
          'Expected bytes and a synthetic credential at the transport port',
        );
      }
    },
  };
};

module.exports = { createTestPorts, recipient };
