import { createHash } from 'node:crypto';
import packagedPin from './plugin-archive-pin.json';

export const MAX_ASSISTANT_ZIP_BYTES = 10 * 1024 * 1024;

interface AssistantPluginArchivePin {
  readonly zipSha256?: string;
}

/**
 * Takes the pin from main-process composition and returns an owned byte snapshot.
 * The loader must use this snapshot to establish a live, isolated document.
 */
export const createAssistantPluginArchiveVerifier = (pin: AssistantPluginArchivePin) => {
  const expected = pin.zipSha256;
  return (candidate: unknown): Buffer | undefined => {
    if (
      typeof expected !== 'string' ||
      !/^[a-f0-9]{64}$/.test(expected) ||
      !(candidate instanceof Uint8Array) ||
      !candidate.byteLength ||
      candidate.byteLength > MAX_ASSISTANT_ZIP_BYTES
    ) {
      return undefined;
    }

    // Include the complete ZIP metadata and give the caller the same bytes we hashed.
    const bytes = Buffer.from(candidate);
    if (createHash('sha256').update(bytes).digest('hex') !== expected) {
      return undefined;
    }
    return bytes;
  };
};

// The app package owns this configuration. An empty pin disables verification.
export const verifyAssistantPluginArchive =
  createAssistantPluginArchiveVerifier(packagedPin);
