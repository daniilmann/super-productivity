import { EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Capacitor } from '@capacitor/core';
import { ReducerManager, Store } from '@ngrx/store';
import type {
  AcceptedRef,
  WeeklyIntentReply,
  WeeklyTaskSaveState as SaveState,
} from '@super-productivity/plugin-api';
import { of } from 'rxjs';
import {
  LAYOUT_FEATURE_NAME,
  layoutReducer,
} from '../core-ui/layout/store/layout.reducer';
import { DataInitService } from '../core/data-init/data-init.service';
import { CapacitorPlatformService } from '../core/platform/capacitor-platform.service';
import { INBOX_PROJECT } from '../features/project/project.const';
import { DEFAULT_TASK } from '../features/tasks/task.model';
import { WeeklyTaskService } from '../features/tasks/weekly-planning/weekly-task.service';
import { WorkContextType } from '../features/work-context/work-context.model';
import { SyncWrapperService } from '../imex/sync/sync-wrapper.service';
import { SINGLETON_KEY, STORE_NAMES } from '../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { SyncFuzzHarness } from '../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { allDataWasLoaded } from '../root-store/meta/all-data-was-loaded.actions';
import { TaskSharedActions } from '../root-store/meta/task-shared.actions';
import { IS_ONLINE$ } from '../util/is-online.token';
import type { PluginBaseCfg, PluginManifest } from './plugin-api.model';
import { PluginBridgeService } from './plugin-bridge.service';
import { PluginCleanupService } from './plugin-cleanup.service';
import { PluginSecurityService } from './plugin-security';
import { PluginRunner } from './plugin-runner';
import { ServerClock } from './save-confirmation/server-clock';
import { WeeklyTaskSaveState } from './save-confirmation/weekly-task-save-state';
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
  let tail = Promise.resolve();
  PluginAPI.onMessage(function(message) {
    return { args: arguments.length, echo: message };
  });
  PluginAPI.onWeeklyMessage(function(message, context) {
    return context.runWeeklyIntent({ mode: message.mode, intent: message.intent }, run => {
      const work = tail.then(run);
      tail = work.catch(() => undefined);
      return work;
    });
  });
`;
const indexHtml = `<!doctype html><html><head><script>
  window.weeklySmoke = (async () => {
    const { rows, week } = await PluginAPI.getWeeklyTaskOverview();
    const plan = taskId => ({
      version: 1, kind: 'plan', taskId, week, requestId: taskId,
      expectedToken: rows.find(row => row.taskId === taskId).lifecycleToken,
    });
    const first = plan('smoke-one');
    const accepted = await PluginAPI.sendWeeklyTaskIntent({ mode: 'submit', intent: first }, 'first');
    const second = await PluginAPI.sendWeeklyTaskIntent({ mode: 'submit', intent: plan('smoke-two') }, 'second');
    const reconciled = await PluginAPI.sendWeeklyTaskIntent({ mode: 'reconcile', intent: first }, 'reconcile');
    const save = await PluginAPI.getWeeklyTaskSaveState(accepted.ref);
    const close = async () => {
      const overview = await PluginAPI.getWeeklyTaskOverview();
      const intent = {
        version: 1, kind: 'close', taskId: first.taskId, requestId: 'close',
        expectedToken: overview.rows.find(row => row.taskId === first.taskId).lifecycleToken,
      };
      return PluginAPI.sendWeeklyTaskIntent({ mode: 'submit', intent }, 'close');
    };
    return { accepted, second, reconciled, save, close };
  })();
</script></head><body></body></html>`;

interface SmokeResult {
  accepted: AcceptedRef;
  second: AcceptedRef;
  reconciled: WeeklyIntentReply;
  save: SaveState;
  close: () => Promise<WeeklyIntentReply>;
}

describe('mounted weekly task document', () => {
  it('plans and reconciles through the runner, then refuses a Telos close without Web Locks on Android', async () => {
    const harness = await SyncFuzzHarness.create();
    const device = await harness.addDevice('WeeklyDocument');
    const scope = createWeeklyTaskPluginTestInjector(
      TestBed.inject(EnvironmentInjector),
      true,
      [
        PluginRunner,
        PluginCleanupService,
        PluginSecurityService,
        { provide: DataInitService, useValue: {} },
        {
          provide: CapacitorPlatformService,
          useValue: {
            platform: 'android',
            isNative: true,
            isLegacyAndroidWebView: false,
          } satisfies Pick<
            CapacitorPlatformService,
            'platform' | 'isNative' | 'isLegacyAndroidWebView'
          >,
        },
        WeeklyTaskService,
        WeeklyTaskCommandRegistry,
        WeeklyTaskSaveState,
        { provide: IS_ONLINE$, useValue: of(true) },
        { provide: SyncWrapperService, useValue: { syncState$: of('IN_SYNC') } },
      ],
    );
    const iframe = document.createElement('iframe');
    const store = TestBed.inject(Store);
    const log = TestBed.inject(OperationLogStoreService);
    try {
      spyOn(Capacitor, 'isPluginAvailable')
        .and.callThrough()
        .withArgs('SafBridge')
        .and.returnValue(true);
      await device.db.put(STORE_NAMES.CLIENT_ID, device.clientId, SINGLETON_KEY);
      const now = Date.parse('2026-12-30T12:00:00Z');
      spyOn(TestBed.inject(ServerClock), 'nowInterval').and.returnValue({
        lowerUtc: now,
        upperUtc: now,
      });
      await harness.as(device, async () => {
        store.dispatch(allDataWasLoaded());
        for (const id of ['smoke-one', 'smoke-two']) {
          await harness.dispatch(
            TaskSharedActions.addTask({
              task: { ...DEFAULT_TASK, id, projectId: INBOX_PROJECT.id },
              workContextType: WorkContextType.PROJECT,
              workContextId: INBOX_PROJECT.id,
              isAddToBacklog: false,
              isAddToBottom: false,
            }),
          );
        }
      });
      await harness.restart(device);
      await harness.as(device, async () => {
        store.dispatch(allDataWasLoaded());
        scope.get(ReducerManager).addReducer(LAYOUT_FEATURE_NAME, layoutReducer);
        const pluginBridge = scope.get(PluginBridgeService);
        const runner = scope.get(PluginRunner);
        expect(
          (await runner.loadPlugin(manifest, pluginCode, baseCfg)).loaded,
        ).toBeTrue();
        const echo = { cmd: 'legacy' };
        expect(await pluginBridge.sendMessageToPlugin(manifest.id, echo)).toEqual({
          args: 1,
          echo,
        });
        const before = await log.getLastSeq();
        const scan = spyOn(log, 'getOpsAfterSeq').and.callThrough();
        const config = {
          manifest,
          baseCfg,
          indexHtml,
          pluginBridge,
          pluginId: manifest.id,
          bridgeGeneration: 1,
          bridgeToken: 'weekly-smoke',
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
          const child = iframe.contentWindow as
            | (Window & { weeklySmoke: Promise<SmokeResult> })
            | null;
          if (!child?.weeklySmoke)
            throw new Error('Expected the mounted document to run its script');
          const { accepted, second, reconciled, save, close } = await child.weeklySmoke;
          expect(accepted.state).toBe('accepted');
          expect(second.state).toBe('accepted');
          expect(reconciled).toEqual(accepted);
          expect(save).toEqual({ state: 'pending', sync: 'ok' });
          expect(scan.calls.allArgs()).toEqual([[0], [before]]);
          expect((await log.getOpsAfterSeq(before)).map(({ op }) => op.id)).toEqual([
            accepted.ref.opId,
            second.ref.opId,
          ]);

          const beforeClose = await log.getLastSeq();
          const descriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
          Object.defineProperty(navigator, 'locks', {
            configurable: true,
            value: undefined,
          });
          try {
            await expectAsync(close()).toBeRejectedWith(
              jasmine.objectContaining({ message: 'weeklyTaskUnavailable' }),
            );
            expect(await log.getOpsAfterSeq(beforeClose)).toEqual([]);
            const overview = await scope.get(WeeklyTaskService).readOverview();
            expect(overview.rows.find((row) => row.taskId === 'smoke-one')?.state).toBe(
              'planned',
            );
          } finally {
            if (descriptor) Object.defineProperty(navigator, 'locks', descriptor);
            else delete (navigator as { locks?: LockManager }).locks;
          }
        } finally {
          unmount(listener);
          window.removeEventListener('message', listener);
          runner.unloadPlugin(manifest.id);
        }
      });
    } finally {
      iframe.remove();
      scope.destroy();
      device.db.close();
      SyncFuzzHarness.dispose();
    }
  }, 15_000);
});
