import type { Injector } from '@angular/core';
import type { PluginInstance } from '../plugin-api.model';
import type { PluginService } from '../plugin.service';
import { JOURNAL_PLUGIN_ID } from '../journal-profile-value';
import { handlePluginMessage, type PluginIframeConfig } from './plugin-iframe.util';
import { mountJournalIframe } from './journal-iframe-bridge';

export const setupPluginIframe = async (
  config: PluginIframeConfig,
  plugin: PluginInstance,
  service: PluginService,
  injector: Injector,
  host: HTMLElement,
  isActive: () => boolean,
): Promise<(() => void) | undefined> => {
  const { pluginId, bridgeGeneration } = config;
  let closed = false;
  const getFrame = (): HTMLIFrameElement | null =>
    host.querySelector<HTMLIFrameElement>('iframe[data-plugin-iframe]');
  const isMounted = (): boolean =>
    !closed &&
    isActive() &&
    service.getPluginIframeGeneration(pluginId) === bridgeGeneration &&
    !!service.getPluginIndexHtml(pluginId);

  if (pluginId === JOURNAL_PLUGIN_ID) {
    config.journal = await mountJournalIframe(injector, host, {
      instance: plugin,
      bridgeToken: config.bridgeToken,
      bridgeGeneration,
      getFrame,
      isMounted: () => {
        if (!isMounted()) return false;
        const state = service.pluginStates().get(pluginId);
        return state?.status === 'loaded' && state.instance === plugin;
      },
      triggerSync: () => config.boundMethods?.triggerSync() ?? Promise.resolve(),
    });
  }

  if (!isMounted()) {
    config.journal?.close();
    return undefined;
  }

  // The srcdoc can post before Angular assigns its ViewChild. Read the mounted frame.
  const listener = (async (received: Event): Promise<void> => {
    const event = received as MessageEvent;
    const iframe = getFrame();
    if (!iframe?.contentWindow || event.source !== iframe.contentWindow || !isMounted())
      return;
    const sourceDocument = iframe.contentDocument;
    const data: unknown = event.data;
    const binding =
      typeof data === 'object' && data && 'documentBinding' in data
        ? data.documentBinding
        : undefined;
    const isCurrent = (): boolean =>
      isMounted() &&
      getFrame() === iframe &&
      iframe.contentWindow === event.source &&
      iframe.contentDocument === sourceDocument &&
      !!binding &&
      sourceDocument?.documentElement.getAttribute('data-sp-save-document') === binding;
    await handlePluginMessage(event, config, isCurrent);
  }) as EventListener;
  window.addEventListener('message', listener);
  return () => {
    closed = true;
    window.removeEventListener('message', listener);
    config.journal?.close();
  };
};
