import { TestBed } from '@angular/core/testing';
import { JOURNAL_PLUGIN_ID } from './journal-profile-value';
import { PluginMetaPersistenceService } from './plugin-meta-persistence.service';
import type { PluginState } from './plugin-state.model';
import { PluginService } from './plugin.service';
import { bootJournalEditor, latch } from './testing/journal-editor.fixtures.fork.spec';

const within = async <T>(work: Promise<T>, phase: string): Promise<T> => {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => {
        reject(new Error(`Timed out waiting for ${phase}`));
      }, 1500);
    });
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(deadline);
  }
};

describe('PluginService initialization with an installed journal editor', () => {
  let service: PluginService;
  let metadata: PluginMetaPersistenceService;

  const journalState = (): PluginState | undefined =>
    service.pluginStates().get(JOURNAL_PLUGIN_ID);

  beforeEach(async () => {
    await bootJournalEditor({ initializeBeforeInstall: false });
    service = TestBed.inject(PluginService);
    metadata = TestBed.inject(PluginMetaPersistenceService);
  });

  it('applies discovery once and shares the activation result with overlapping callers', async () => {
    const discoveryStarted = latch<undefined>();
    const releaseDiscovery = latch<undefined>();
    const startupFinished = latch<undefined>();
    const readEnabled = metadata.isPluginEnabled.bind(metadata);
    const discovery = spyOn(metadata, 'isPluginEnabled').and.callFake(async (id) => {
      if (discovery.calls.count() === 1) {
        discoveryStarted.resolve(undefined);
        await releaseDiscovery.promise;
      } else {
        // Make a duplicate discovery observable after startup has consumed its result.
        await startupFinished.promise;
      }
      return readEnabled(id);
    });
    const activationInputs: Array<PluginState['status'] | undefined> = [];
    const activate = service.activatePlugin.bind(service);
    spyOn(service, 'activatePlugin').and.callFake((...args) => {
      activationInputs.push(journalState()?.status);
      return activate(...args);
    });

    const startup = service
      .initializePlugins()
      .then(journalState)
      .finally(() => {
        startupFinished.resolve(undefined);
      });
    try {
      await within(
        Promise.race([
          discoveryStarted.promise,
          startup.then(() => {
            throw new Error('Startup finished before reading cached plugin metadata');
          }),
        ]),
        'startup discovery',
      );
      const route = service.initializePlugins();
      const completed = Promise.all([startup, route.then(journalState)]);
      await expectAsync(route).toBePending();
      releaseDiscovery.resolve(undefined);

      const [fromStartup, fromRoute] = await within(completed, 'both initializations');
      expect(discovery).toHaveBeenCalledOnceWith(JOURNAL_PLUGIN_ID);
      expect(activationInputs).toEqual(['not-loaded']);
      expect(fromStartup?.status).toBe('loaded');
      expect(fromStartup?.instance?.loaded).toBeTrue();
      expect(fromRoute?.instance).toBe(fromStartup?.instance);
    } finally {
      releaseDiscovery.resolve(undefined);
    }
  }, 5000);

  it('keeps the active instance on a sequential call after successful startup', async () => {
    const discovery = spyOn(metadata, 'isPluginEnabled').and.callThrough();
    const activation = spyOn(service, 'activatePlugin').and.callThrough();

    await within(service.initializePlugins(), 'initial startup');
    const instance = journalState()?.instance;
    expect(instance?.loaded).toBeTrue();

    await within(service.initializePlugins(), 'sequential initialization');
    expect(discovery).toHaveBeenCalledOnceWith(JOURNAL_PLUGIN_ID);
    expect(activation).toHaveBeenCalledOnceWith(JOURNAL_PLUGIN_ID);
    expect(journalState()?.instance).toBe(instance);
  }, 5000);

  it('propagates a startup failure and retries discovery and activation on the next call', async () => {
    const discovery = spyOn(metadata, 'isPluginEnabled').and.callThrough();
    const failure = new Error('Activation interrupted');
    const activation = spyOn(service, 'activatePlugin').and.rejectWith(failure);

    await expectAsync(
      within(service.initializePlugins(), 'failed startup'),
    ).toBeRejectedWith(failure);
    expect(journalState()?.status).toBe('not-loaded');

    activation.and.callThrough();
    await within(service.initializePlugins(), 'startup retry');
    expect(discovery.calls.allArgs()).toEqual([[JOURNAL_PLUGIN_ID], [JOURNAL_PLUGIN_ID]]);
    expect(activation.calls.allArgs()).toEqual([
      [JOURNAL_PLUGIN_ID],
      [JOURNAL_PLUGIN_ID],
    ]);
    expect(journalState()?.status).toBe('loaded');
    expect(journalState()?.instance?.loaded).toBeTrue();
  }, 5000);
});
