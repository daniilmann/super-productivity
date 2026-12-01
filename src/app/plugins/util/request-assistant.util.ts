import { IS_ELECTRON } from '../../app.constants';

export const getAssistantPluginOpener = (): Window['requestAssistantPlugin'] => {
  const request = IS_ELECTRON ? window.requestAssistantPlugin : undefined;
  return request && ((krRef) => request(krRef).catch(() => false));
};
