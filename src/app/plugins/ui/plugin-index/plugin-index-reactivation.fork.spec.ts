import { ComponentFixture, TestBed } from '@angular/core/testing';
import { convertToParamMap } from '@angular/router';
import { of } from 'rxjs';
import { JOURNAL_PLUGIN_ID } from '../../journal-profile-value';
import { PluginCacheService } from '../../plugin-cache.service';
import { PluginMetaPersistenceService } from '../../plugin-meta-persistence.service';
import { PluginService } from '../../plugin.service';
import {
  bootJournalEditor,
  latch,
} from '../../testing/journal-editor.fixtures.fork.spec';
import { PluginIndexComponent } from './plugin-index.component';

describe('Installed journal plugin route', () => {
  let service: PluginService;

  beforeEach(async () => {
    await bootJournalEditor({
      initializeBeforeInstall: false,
      route: { paramMap: of(convertToParamMap({ pluginId: JOURNAL_PLUGIN_ID })) },
    });
    service = TestBed.inject(PluginService);
  });

  const openRoute = (): ComponentFixture<PluginIndexComponent> => {
    const fixture = TestBed.createComponent(PluginIndexComponent);
    fixture.detectChanges();
    return fixture;
  };

  const getFrame = (
    fixture: ComponentFixture<PluginIndexComponent>,
  ): HTMLIFrameElement | null =>
    (fixture.nativeElement as HTMLElement).querySelector('iframe[data-plugin-iframe]');

  const isEditorVisible = (fixture: ComponentFixture<PluginIndexComponent>): boolean => {
    const frame = getFrame(fixture);
    return (
      frame !== null &&
      !frame.classList.contains('hidden') &&
      frame.srcdoc.includes('id="result"')
    );
  };

  const waitForEditor = async (
    fixture: ComponentFixture<PluginIndexComponent>,
  ): Promise<boolean> => {
    const deadline = performance.now() + 500;
    do {
      await fixture.whenStable();
      if (isEditorVisible(fixture)) return true;
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    } while (performance.now() < deadline);
    return false;
  };

  it('displays the editor on initial route opening after ZIP installation', async () => {
    const route = openRoute();
    expect(await waitForEditor(route)).toBeTrue();
  });

  it('displays the editor on reopening during startup reactivation', async () => {
    const discoveryStarted = latch<undefined>();
    const finishDiscovery = latch<boolean>();
    const metadata = TestBed.inject(PluginMetaPersistenceService);
    const isEnabled = metadata.isPluginEnabled.bind(metadata);
    let holdDiscovery = true;
    spyOn(metadata, 'isPluginEnabled').and.callFake((id) => {
      if (id === JOURNAL_PLUGIN_ID && holdDiscovery) {
        holdDiscovery = false;
        discoveryStarted.resolve(undefined);
        return finishDiscovery.promise;
      }
      return isEnabled(id);
    });

    // Deferred app startup and the index route both initialize the plugin system.
    const startup = service.initializePlugins();
    try {
      await discoveryStarted.promise;
      const firstRoute = openRoute();
      if (!(await waitForEditor(firstRoute))) {
        // Initialization may wait for the startup call instead of overlapping it.
        finishDiscovery.resolve(true);
        await startup;
      }
      expect(await waitForEditor(firstRoute))
        .withContext('first opening')
        .toBeTrue();
      firstRoute.destroy();

      const firstInstance = service.pluginStates().get(JOURNAL_PLUGIN_ID)?.instance;
      const readGeneration = service.getPluginIframeGeneration.bind(service);
      const getIndex = service.getPluginIndexHtml.bind(service);
      const readinessDuringSetup: string[] = [];
      const pendingIndexRead = latch<undefined>();
      spyOn(service, 'getPluginIndexHtml').and.callFake((id) => {
        const status = service.pluginStates().get(id)?.status ?? 'absent';
        readinessDuringSetup.push(status);
        if (status !== 'loaded') pendingIndexRead.resolve(undefined);
        return getIndex(id);
      });
      const cache = TestBed.inject(PluginCacheService);
      const getCachedPlugin = cache.getPlugin.bind(cache);
      spyOn(cache, 'getPlugin').and.callFake(async (id) => {
        // Keep the normal cache read in flight through the route's readiness check.
        const endOfCacheDelay = setTimeout(() => {
          pendingIndexRead.resolve(undefined);
        }, 100);
        try {
          await pendingIndexRead.promise;
          return await getCachedPlugin(id);
        } finally {
          clearTimeout(endOfCacheDelay);
        }
      });
      // Resume the startup discovery after the second route has read its index.
      // Its continuation runs while iframe setup awaits the journal runtime import.
      spyOn(service, 'getPluginIframeGeneration').and.callFake((id) => {
        finishDiscovery.resolve(true);
        return readGeneration(id);
      });
      const reopened = openRoute();
      await startup;
      const ready = service.pluginStates().get(JOURNAL_PLUGIN_ID);
      expect(ready?.status).toBe('loaded');

      const visible = await waitForEditor(reopened);
      expect(visible)
        .withContext(
          `index reads: ${readinessDuringSetup.join(', ')}; ` +
            `reactivated: ${String(ready?.instance !== firstInstance)}; ` +
            `loading: ${String(reopened.componentInstance.isLoading())}; ` +
            `empty iframe: ${String(getFrame(reopened)?.srcdoc === '<html><body></body></html>')}`,
        )
        .toBeTrue();
    } finally {
      finishDiscovery.resolve(true);
      await startup;
    }
  });
});
