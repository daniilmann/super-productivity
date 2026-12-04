import { ElementRef, inject, Injector } from '@angular/core';
import { firstValueFrom, from, of, timeout } from 'rxjs';
import { PluginLog } from '../../core/log';
import type { PluginInstance } from '../plugin-api.model';
import { PluginBridgeService } from '../plugin-bridge.service';
import { PluginService } from '../plugin.service';
import { JOURNAL_PLUGIN_ID } from '../journal-profile-value';
import {
  buildPluginIframeHtml,
  handlePluginMessage,
  type PluginIframeConfig,
} from './plugin-iframe.util';
import { mountJournalIframe } from './journal-iframe-bridge';
import * as weeklyDocument from '../weekly-task-document';
import { PluginIframeMessageType } from '@super-productivity/plugin-api';
import { WEEKLY_TASK_OVERVIEW_METHOD } from '../weekly-task-port';

const isWeeklyDocumentMessage = (value: unknown): boolean => {
  if (!value || typeof value !== 'object') return false;
  const data = value as Record<string, unknown>;
  if (data.type === PluginIframeMessageType.API_CALL) {
    return [
      WEEKLY_TASK_OVERVIEW_METHOD,
      'getWeeklyTaskSaveState',
      'applyWeeklyTaskCommand',
      'applyWeeklyTaskSave',
    ].some((method) => method === data.method);
  }
  const message = data.message;
  return (
    data.type === PluginIframeMessageType.MESSAGE &&
    !!message &&
    typeof message === 'object' &&
    'cmd' in message &&
    message.cmd === 'weeklyTaskIntent'
  );
};

const setupPluginIframe = async (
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

  if (
    !isMounted() ||
    (pluginId === JOURNAL_PLUGIN_ID &&
      service.pluginStates().get(pluginId)?.instance !== plugin)
  ) {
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
    const current = isWeeklyDocumentMessage(data)
      ? (): boolean =>
          isMounted() && weeklyDocument.matches(config, event, getFrame(), sourceDocument)
      : isCurrent;
    await handlePluginMessage(event, config, current);
  }) as EventListener;
  window.addEventListener('message', listener);
  weeklyDocument.mount(config, listener, getFrame, isMounted);
  return () => {
    closed = true;
    weeklyDocument.unmount(listener);
    window.removeEventListener('message', listener);
    config.journal?.close();
  };
};

const getIndexHtmlWhenLoaded = async (
  service: PluginService,
  pluginId: string,
  isActive: () => boolean,
): Promise<string | null> => {
  const indexHtml = service.getPluginIndexHtml(pluginId);
  if (indexHtml) return indexHtml;

  const state = service.pluginStates().get(pluginId);
  if (state?.status === 'loading') {
    PluginLog.log(`Plugin ${pluginId} is still loading, waiting before opening index`);
  } else if (
    pluginId === JOURNAL_PLUGIN_ID &&
    state?.isEnabled &&
    state.status === 'not-loaded'
  ) {
    // Let startup reach `loading` if it has already entered activatePlugin.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const current = service.pluginStates().get(pluginId);
    if (current?.isEnabled && current.status === 'not-loaded') {
      if (!isActive()) return null;
      // Match the service's wait for an activation that is already in progress.
      await firstValueFrom(
        from(service.activatePlugin(pluginId)).pipe(
          timeout({ first: 10_000, with: () => of(null) }),
        ),
      );
      return isActive() ? service.getPluginIndexHtml(pluginId) : null;
    }
    if (current?.status !== 'loading') {
      return service.getPluginIndexHtml(pluginId);
    }
  } else {
    return indexHtml;
  }
  await service.activatePlugin(pluginId);
  return service.getPluginIndexHtml(pluginId);
};

interface LoadedIframe {
  html: string;
  close: () => void;
}

export const createPluginIframeLoader = (): ((
  pluginId: string,
  isActive: () => boolean,
) => Promise<LoadedIframe | undefined>) => {
  const service = inject(PluginService);
  const pluginBridge = inject(PluginBridgeService);
  const injector = inject(Injector);
  const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  const load = async (
    pluginId: string,
    isActive: () => boolean,
  ): Promise<LoadedIframe | undefined> => {
    PluginLog.log(`Loading plugin index for: ${pluginId}`);
    const indexHtml = await getIndexHtmlWhenLoaded(service, pluginId, isActive);
    if (!isActive()) return;
    const plugins = await service.getAllPlugins();
    const plugin = plugins.find((entry) => entry.manifest.id === pluginId);
    if (!plugin) throw new Error('Plugin not found');
    if (!indexHtml) {
      if (!plugin.manifest.iFrame) throw new Error('Plugin does not support iframes');
      throw new Error(plugin.error || 'Plugin index.html not loaded');
    }

    const baseCfg = await service.getBaseCfg();
    if (!isActive()) return;
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const config: PluginIframeConfig = {
      pluginId,
      manifest: plugin.manifest,
      indexHtml,
      baseCfg,
      pluginBridge,
      bridgeToken: Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
        '',
      ),
      bridgeGeneration: service.getPluginIframeGeneration(pluginId),
      boundMethods: pluginBridge.createBoundMethods(pluginId, plugin.manifest),
    };
    const close = await setupPluginIframe(
      config,
      plugin,
      service,
      injector,
      host,
      isActive,
    );
    if (!close) return;
    try {
      return { html: buildPluginIframeHtml(config), close };
    } catch (error) {
      close();
      throw error;
    }
  };

  return async (pluginId, isActive) => {
    if (!service.isInitialized()) {
      try {
        await service.initializePlugins();
      } catch (error) {
        PluginLog.err('Failed to initialize plugin system:', error);
        throw new Error('Failed to initialize plugin system');
      }
      if (!isActive()) return;
    }

    const iframe = await load(pluginId, isActive);
    if (iframe || !isActive() || pluginId !== JOURNAL_PLUGIN_ID) return iframe;

    // Startup can replace the instance while the journal runtime import is pending.
    // Re-read the current index through the ordinary activation path once.
    const reopened = await load(pluginId, isActive);
    if (reopened || !isActive()) return reopened;
    throw new Error('Plugin index.html not loaded');
  };
};
