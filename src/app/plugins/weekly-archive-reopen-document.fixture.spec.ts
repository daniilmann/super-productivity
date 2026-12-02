import { EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { WeeklyIframeMethods } from '@super-productivity/plugin-api';
import { DataInitService } from '../core/data-init/data-init.service';
import { WeeklyTaskService } from '../features/tasks/weekly-planning/weekly-task.service';
import type { PluginBaseCfg, PluginManifest } from './plugin-api.model';
import { PluginBridgeService } from './plugin-bridge.service';
import { PluginCleanupService } from './plugin-cleanup.service';
import { PluginRunner } from './plugin-runner';
import { PluginSecurityService } from './plugin-security';
import { buildPluginIframeHtml, handlePluginMessage } from './util/plugin-iframe.util';
import { WeeklyTaskCommandRegistry } from './weekly-task-command-registry';
import { matches, mount, unmount } from './weekly-task-document';
import { createWeeklyTaskPluginTestInjector } from './weekly-task-plugin-test-injector';

const manifest: PluginManifest = {
  id: 'sp-telos',
  name: 'Telos',
  iFrame: true,
  isSkipMenuEntry: true,
  manifestVersion: 1,
  version: '1.0.0',
  minSupVersion: '1.0.0',
  hooks: [],
  permissions: [],
};
const baseCfg: PluginBaseCfg = {
  theme: 'light',
  appVersion: '20.0.0',
  platform: 'web',
  isDev: false,
};
const pluginCode = `
  PluginAPI.onMessage((request, context) =>
    context.runWeeklyIntent({ mode: request.mode, intent: request.intent }, run => run()));
`;
const indexHtml = '<!doctype html><script>window.weeklyApi = PluginAPI;</script>';

export const withWeeklyDocument = async <T>(
  use: (api: WeeklyIframeMethods) => Promise<T>,
): Promise<T> => {
  const scope = createWeeklyTaskPluginTestInjector(
    TestBed.inject(EnvironmentInjector),
    true,
    [
      PluginRunner,
      PluginCleanupService,
      PluginSecurityService,
      { provide: DataInitService, useValue: {} },
      WeeklyTaskService,
      WeeklyTaskCommandRegistry,
    ],
  );
  const iframe = document.createElement('iframe');
  try {
    const runner = scope.get(PluginRunner);
    expect((await runner.loadPlugin(manifest, pluginCode, baseCfg)).loaded).toBeTrue();
    const config = {
      manifest,
      baseCfg,
      indexHtml,
      pluginBridge: scope.get(PluginBridgeService),
      pluginId: manifest.id,
      bridgeGeneration: 1,
      bridgeToken: 'archive-reopen',
    };
    const listener: EventListener = (raw) => {
      const event = raw as MessageEvent<unknown>;
      if (event.source !== iframe.contentWindow) return;
      const sourceDocument = iframe.contentDocument;
      void handlePluginMessage(event, config, () =>
        matches(config, event, iframe, sourceDocument),
      );
    };
    const loaded = new Promise<void>((resolve) => {
      iframe.addEventListener(
        'load',
        () => {
          resolve();
        },
        { once: true },
      );
    });
    window.addEventListener('message', listener);
    try {
      mount(
        config,
        listener,
        () => iframe,
        () => iframe.isConnected,
      );
      iframe.srcdoc = buildPluginIframeHtml(config);
      document.body.append(iframe);
      await loaded;
      const child: (Window & { weeklyApi?: WeeklyIframeMethods }) | null =
        iframe.contentWindow;
      if (!child?.weeklyApi) throw new Error('Expected the mounted weekly task API');
      return await use(child.weeklyApi);
    } catch (error) {
      // Copy a rejection from the iframe before tearing down its document.
      if (
        !(error instanceof Error) &&
        typeof error === 'object' &&
        error &&
        'message' in error &&
        typeof error.message === 'string'
      ) {
        throw new Error(error.message);
      }
      throw error;
    } finally {
      unmount(listener);
      window.removeEventListener('message', listener);
      runner.unloadPlugin(manifest.id);
    }
  } finally {
    iframe.remove();
    scope.destroy();
  }
};
