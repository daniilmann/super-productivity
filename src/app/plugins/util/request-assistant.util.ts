import { IS_ELECTRON } from '../../app.constants';

export const getAssistantPluginOpener = (): Window['requestAssistantPlugin'] => {
  const request = IS_ELECTRON ? window.requestAssistantPlugin : undefined;
  return request && ((krRef) => request(krRef).catch(() => false));
};

export const offerAssistantPluginArchive = async (
  pluginId: string,
  bytes: Uint8Array,
): Promise<void> => {
  if (!IS_ELECTRON || pluginId !== 'sp-telos') return;
  const { offerAssistantPluginArchive: offer } = window as Window & {
    offerAssistantPluginArchive?: (zip: Uint8Array) => Promise<void>;
  };
  await offer?.(bytes).catch(() => undefined);
};
