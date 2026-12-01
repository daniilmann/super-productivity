import { unzipSync } from 'fflate';

export const ASSISTANT_PLUGIN_PAGE = 'assistant.html';

const MAX_ASSET_BYTES = 16 * 1024 * 1024;
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
};

interface AssistantPluginAsset {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
}

const getContentType = (name: string): string | undefined => {
  if (name === ASSISTANT_PLUGIN_PAGE) {
    return 'text/html; charset=utf-8';
  }
  if (!/^assistant\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.(?:css|m?js)$/.test(name)) {
    return undefined;
  }
  return CONTENT_TYPES[name.slice(name.lastIndexOf('.') + 1)];
};

// Only the separately packaged assistant UI is served. Never extract to disk
// or fall back to the manually installed plugin's extracted files.
export const readAssistantPluginAssets = (
  verifiedZip: Uint8Array,
): ReadonlyMap<string, AssistantPluginAsset> => {
  const contentTypes = new Map<string, string>();
  let totalSize = 0;
  const files: Partial<Record<string, Uint8Array>> = unzipSync(verifiedZip, {
    filter: ({ name, originalSize }) => {
      const contentType = getContentType(name);
      if (!contentType) {
        return false;
      }
      totalSize += originalSize;
      if (contentTypes.has(name) || totalSize > MAX_ASSET_BYTES) {
        throw new Error('Invalid assistant archive assets');
      }
      contentTypes.set(name, contentType);
      return true;
    },
  });
  if (!files[ASSISTANT_PLUGIN_PAGE]?.length) {
    throw new Error('Missing assistant archive entry');
  }

  const assets = new Map<string, AssistantPluginAsset>();
  for (const [name, contentType] of contentTypes) {
    const bytes = files[name];
    if (!bytes) {
      throw new Error('Missing assistant archive asset');
    }
    assets.set(name, { bytes: new Uint8Array(bytes), contentType });
  }
  return assets;
};
