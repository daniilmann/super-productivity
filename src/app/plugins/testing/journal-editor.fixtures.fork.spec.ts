import {
  ɵAnimationRendererFactory as AnimationRendererFactory,
  ɵcreateEngine as createAnimationEngine,
} from '@angular/animations/browser';
import { HttpClient } from '@angular/common/http';
import { DOCUMENT, inject, NgZone, RendererFactory2, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { ɵDomRendererFactory2 as DomRendererFactory } from '@angular/platform-browser';
import { ActivatedRoute, Router } from '@angular/router';
import { provideEffects } from '@ngrx/effects';
import { provideStore } from '@ngrx/store';
import { TranslateModule } from '@ngx-translate/core';
import type { PluginAPI } from '@super-productivity/plugin-api';
import { strToU8, zipSync } from 'fflate';
import { EMPTY, of } from 'rxjs';
import type { JournalViewApiV1 } from '../../../../packages/plugin-api/src/journal-profile';
import { LayoutService } from '../../core-ui/layout/layout.service';
import { DataInitService } from '../../core/data-init/data-init.service';
import { DateService } from '../../core/date/date.service';
import { NotifyService } from '../../core/notify/notify.service';
import { SnackService } from '../../core/snack/snack.service';
import { CustomThemeService } from '../../core/theme/custom-theme.service';
import { GlobalThemeService } from '../../core/theme/global-theme.service';
import { ClientIdService } from '../../core/util/client-id.service';
import { TaskArchiveService } from '../../features/archive/task-archive.service';
import { GlobalConfigService } from '../../features/config/global-config.service';
import { ProjectService } from '../../features/project/project.service';
import { TagService } from '../../features/tag/tag.service';
import { TaskService } from '../../features/tasks/task.service';
import { WorkContextService } from '../../features/work-context/work-context.service';
import { SyncWrapperService } from '../../imex/sync/sync-wrapper.service';
import {
  WEB_JOURNAL_PROFILE,
  WebJournalProfile,
} from '../../imex/sync/web-journal-profile';
import {
  operationCaptureMetaReducer,
  setOperationCaptureService,
} from '../../op-log/capture/operation-capture.meta-reducer';
import { OperationCaptureService } from '../../op-log/capture/operation-capture.service';
import { OperationLogEffects } from '../../op-log/capture/operation-log.effects';
import { OperationLogCompactionService } from '../../op-log/persistence/operation-log-compaction.service';
import { OperationLogStoreService } from '../../op-log/persistence/operation-log-store.service';
import { ImmediateUploadService } from '../../op-log/sync/immediate-upload.service';
import { OperationWriteFlushService } from '../../op-log/sync/operation-write-flush.service';
import { SuperSyncStatusService } from '../../op-log/sync/super-sync-status.service';
import { VectorClockService } from '../../op-log/sync/vector-clock.service';
import { IS_ONLINE$ } from '../../util/is-online.token';
import { PluginHttpService } from '../issue-provider/plugin-http.service';
import { JOURNAL_PLUGIN_ID } from '../journal-profile-value';
import { PluginOAuthBridgeService } from '../oauth/plugin-oauth-bridge.service';
import type { PluginManifest } from '../plugin-api.model';
import { PluginConfigService } from '../plugin-config.service';
import { PluginMetaPersistenceService } from '../plugin-meta-persistence.service';
import { PluginRunner } from '../plugin-runner';
import { PluginService } from '../plugin.service';
import { PluginSecretService } from '../secret/plugin-secret.service';
import {
  PLUGIN_USER_DATA_FEATURE_NAME,
  pluginUserDataReducer,
} from '../store/plugin-user-data.reducer';
import { PluginIndexComponent } from '../ui/plugin-index/plugin-index.component';
import { composeId } from '../util/plugin-persistence-key.util';

const FORM = `<!doctype html><html><body>
  <output id="result"></output>
  <script>
    const pending = new Map();
    const sourceDocument = document;
    window.sendEditorMessage = (messageId, message, marked) => {
      const documentBinding = marked
        ? document.documentElement.getAttribute('data-sp-save-document')
        : undefined;
      if (marked && !documentBinding) throw new Error('Editor document was not registered');
      const reply = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(messageId);
          reject(new Error('No matching editor reply: ' + messageId));
        }, 2000);
        pending.set(messageId, { documentBinding, resolve, reject, timer });
      });
      window.parent.postMessage({
        type: 'PLUGIN_MESSAGE',
        messageId,
        ...(marked ? { documentBinding } : {}),
        message
      }, '*');
      return reply;
    };
    window.addEventListener('message', ({ source, data }) => {
      if (source !== window.parent || !data) return;
      const request = pending.get(data.messageId);
      if (!request || request.documentBinding !== data.documentBinding) return;
      if (window.frameElement?.contentDocument !== sourceDocument) return;
      if (data.type === 'PLUGIN_MESSAGE_ERROR') {
        clearTimeout(request.timer);
        pending.delete(data.messageId);
        request.reject(new Error(data.error));
      } else if (data.type === 'PLUGIN_MESSAGE_RESPONSE') {
        clearTimeout(request.timer);
        pending.delete(data.messageId);
        sourceDocument.getElementById('result').textContent = JSON.stringify(data.result);
        request.resolve(data.result);
      }
    });
  </script>
</body></html>`;

const EXECUTOR = `
  plugin.onMessage(async (message, context) => {
    if (message.cmd === 'compatibility') return plugin.loadSyncedData('editor-preview');
    if (message.cmd !== 'apply') throw new Error('Unknown editor command');
    if (!('expectedWipe' in message)) {
      for (const { key, value } of message.plan.writes) await plugin.persistDataSynced(value, key);
      return { transferred: message.plan.writes.length, contextual: context !== undefined };
    }
    const { journalBinding } = context ?? {};
    if (!journalBinding || 'journalBinding' in message || 'documentBinding' in message) {
      throw new Error('Expected the separate journal message context');
    }
    if (!await plugin.validateJournalProfileBinding(journalBinding)) {
      throw new Error('The active journal message is not bound to its executor');
    }
    const [{ key, base, value }] = message.plan.writes;
    return plugin.captureJournalWrite(journalBinding, {
      requestId: message.requestId,
      key,
      base,
      value,
      ver: JSON.parse(value).ver,
      expectedWipe: message.expectedWipe,
      forceSync: message.forceSync === true
    });
  });
`;

type EditorApi = JournalViewApiV1 & Pick<PluginAPI, 'getSyncedDataSaveState'>;

interface EditorWindow extends Window {
  PluginAPI: EditorApi;
  readonly sendEditorMessage: (
    messageId: string,
    message: object,
    marked: boolean,
  ) => Promise<unknown>;
}

interface EditorDocument {
  document: Document;
  api: EditorApi;
  send: EditorWindow['sendEditorMessage'];
  output(): string | null | undefined;
}

interface OpenEditor extends EditorDocument {
  close(): void;
  reload(): Promise<EditorDocument>;
}

interface JournalEditorFixture {
  open(): Promise<OpenEditor>;
  acknowledge(keys: string[]): Promise<void>;
  runner: PluginRunner;
}

const waitForDocument = (
  frame: HTMLIFrameElement,
  previous?: Document,
): Promise<Document> =>
  new Promise((resolve) => {
    const loaded = (): void => {
      const doc = frame.contentDocument;
      if (
        doc &&
        doc !== previous &&
        doc.readyState === 'complete' &&
        doc.documentElement.hasAttribute('data-sp-save-document')
      ) {
        frame.removeEventListener('load', loaded);
        resolve(doc);
      }
    };
    frame.addEventListener('load', loaded);
    loaded();
  });

export const latch = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (release = resolve));
  return { promise, resolve: release };
};

export const bootJournalEditor = async ({
  executor = EXECUTOR,
  initializeBeforeInstall = true,
  route = { paramMap: EMPTY },
}: {
  executor?: string;
  initializeBeforeInstall?: boolean;
  route?: Pick<ActivatedRoute, 'paramMap'>;
} = {}): Promise<JournalEditorFixture> => {
  const generation = 'admitted-journal-test-generation';
  const reserveLocalAppend: WebJournalProfile['reserveLocalAppend'] = (requested) =>
    requested === generation;
  TestBed.configureTestingModule({
    imports: [PluginIndexComponent, TranslateModule.forRoot()],
    providers: [
      {
        provide: RendererFactory2,
        useFactory: () =>
          new AnimationRendererFactory(
            inject(DomRendererFactory),
            createAnimationEngine('noop', inject(DOCUMENT)),
            inject(NgZone),
          ),
      },
      provideStore(
        { [PLUGIN_USER_DATA_FEATURE_NAME]: pluginUserDataReducer },
        { metaReducers: [operationCaptureMetaReducer] },
      ),
      provideEffects(OperationLogEffects),
      { provide: HttpClient, useValue: { get: () => of(null) } },
      {
        provide: PluginMetaPersistenceService,
        useValue: { isPluginEnabled: () => Promise.resolve(true) },
      },
      {
        provide: WEB_JOURNAL_PROFILE,
        useValue: {
          captureGeneration: generation,
          canExchange: true,
          hasBoundSubject: true,
          canExchangeWith: (isSuperSync: boolean) => isSuperSync,
          ownership$: of(true),
          exchangeAllowed$: of(true),
          exchangePolicyChanges$: of([true, { status: 'ready', generation }, false]),
          reserveLocalAppend,
        },
      },
      { provide: LayoutService, useValue: { isPanelResizing: signal(false) } },
      {
        provide: GlobalThemeService,
        useValue: { isDarkTheme: signal(false), darkMode: signal('light') },
      },
      { provide: CustomThemeService, useValue: { appliedThemeVersion: signal(0) } },
      { provide: ActivatedRoute, useValue: route },
      { provide: WorkContextService, useValue: { activeWorkContext$: of(null) } },
      { provide: SyncWrapperService, useValue: { syncState$: of('IN_SYNC') } },
      { provide: IS_ONLINE$, useValue: of(true) },
      { provide: GlobalConfigService, useValue: { localization: signal(undefined) } },
      {
        provide: VectorClockService,
        useValue: { getCurrentVectorClock: () => Promise.resolve({}) },
      },
      { provide: OperationLogCompactionService, useValue: { compact: () => undefined } },
      { provide: ImmediateUploadService, useValue: { trigger: () => undefined } },
      {
        provide: SuperSyncStatusService,
        useValue: { updatePendingOpsStatus: () => undefined },
      },
      { provide: SnackService, useValue: { open: () => undefined } },
      ...[
        MatDialog,
        Router,
        NotifyService,
        TaskService,
        ProjectService,
        TagService,
        PluginConfigService,
        TaskArchiveService,
        PluginHttpService,
        PluginOAuthBridgeService,
        PluginSecretService,
        DataInitService,
        DateService,
      ].map((provide) => ({ provide, useValue: {} })),
    ],
  });

  setOperationCaptureService(TestBed.inject(OperationCaptureService));
  await TestBed.inject(ClientIdService).persistClientId('B_journalEditorTest');
  const log = TestBed.inject(OperationLogStoreService);
  const flush = TestBed.inject(OperationWriteFlushService);
  const pluginService = TestBed.inject(PluginService);
  const runner = TestBed.inject(PluginRunner);
  if (initializeBeforeInstall) await pluginService.initializePlugins();
  const manifest: PluginManifest = {
    id: JOURNAL_PLUGIN_ID,
    name: 'Journal editor test',
    iFrame: true,
    isSkipMenuEntry: true,
    manifestVersion: 1,
    version: '1.0.0',
    minSupVersion: '1.0.0',
    hooks: [],
    permissions: [],
  };
  const files: Record<string, Uint8Array> = {};
  files['manifest.json'] = strToU8(JSON.stringify(manifest));
  files['plugin.js'] = strToU8(executor);
  files['index.html'] = strToU8(FORM);
  const zip = Uint8Array.from(zipSync(files));
  const installed = await pluginService.loadPluginFromZip(new File([zip], 'journal.zip'));
  expect(installed.loaded)
    .withContext(installed.error ?? 'installed editor')
    .toBeTrue();
  expect(runner.getLoadedPlugin(JOURNAL_PLUGIN_ID)).toBe(installed);
  expect(await pluginService.getAllPlugins()).toContain(installed);

  const initialize = spyOn(PluginIndexComponent.prototype, 'ngOnInit').and.callThrough();
  const open = async (): Promise<OpenEditor> => {
    const fixture = TestBed.createComponent(PluginIndexComponent);
    const host = fixture.nativeElement as HTMLElement;
    const close = (): void => {
      fixture.destroy();
      host.remove();
    };
    try {
      fixture.componentRef.setInput('directPluginId', JOURNAL_PLUGIN_ID);
      fixture.componentRef.setInput('showFullUI', false);
      document.body.appendChild(host);
      fixture.detectChanges();
      await initialize.calls.mostRecent().returnValue;
      fixture.detectChanges();
      const frame = host.querySelector<HTMLIFrameElement>('iframe[data-plugin-iframe]');
      if (!frame)
        throw new Error(fixture.componentInstance.error() ?? 'Missing editor iframe');
      const original = await waitForDocument(frame);

      const current = (doc: Document): EditorDocument => {
        const view = frame.contentWindow as EditorWindow | null;
        if (!view) throw new Error('Missing editor window');
        return {
          document: doc,
          api: view.PluginAPI,
          send: view.sendEditorMessage,
          output: () => doc.getElementById('result')?.textContent,
        };
      };
      return {
        ...current(original),
        close,
        reload: async () => {
          const source = frame.contentWindow;
          const loaded = waitForDocument(frame, original);
          frame.srcdoc = frame.srcdoc;
          const replacement = await loaded;
          expect(frame.contentWindow).toBe(source);
          return current(replacement);
        },
      };
    } catch (error) {
      close();
      throw error;
    }
  };

  const acknowledge = async (keys: string[]): Promise<void> => {
    await flush.flushPendingWrites();
    const requestedIds = keys.map((key) => composeId(JOURNAL_PLUGIN_ID, key));
    const operations = (await log.getUnsynced()).filter(({ op }) =>
      requestedIds.includes(op.entityId ?? ''),
    );
    expect(operations.map(({ op }) => op.entityId)).toEqual(
      jasmine.arrayWithExactContents(requestedIds),
    );
    await log.markSynced(operations.map(({ seq }) => seq));
  };
  return { open, acknowledge, runner };
};
