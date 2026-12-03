import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { Action, provideStore } from '@ngrx/store';
import { TranslateService } from '@ngx-translate/core';
import { BehaviorSubject, firstValueFrom, of } from 'rxjs';
import { DataInitStateService } from '../../core/data-init/data-init-state.service';
import { SnackService } from '../../core/snack/snack.service';
import { DEFAULT_GLOBAL_CONFIG } from '../../features/config/default-global-config.const';
import { SyncConfig } from '../../features/config/global-config.model';
import { GlobalConfigService } from '../../features/config/global-config.service';
import { updateGlobalConfigSection } from '../../features/config/store/global-config.actions';
import {
  CONFIG_FEATURE_NAME,
  globalConfigReducer,
} from '../../features/config/store/global-config.reducer';
import { ReminderService } from '../../features/reminder/reminder.service';
import { RemoteTrackingAndroidNotifierService } from '../../features/tracking-presence/remote-tracking-android-notifier.service';
import { TrackingPresenceService } from '../../features/tracking-presence/tracking-presence.service';
import { OperationCaptureService } from '../../op-log/capture/operation-capture.service';
import { ActionType, OperationLogEntry, OpType } from '../../op-log/core/operation.types';
import { OperationLogStoreService } from '../../op-log/persistence/operation-log-store.service';
import { createWebdavProvider } from '../../op-log/sync-providers/file-based/webdav/webdav';
import { SyncProviderManager } from '../../op-log/sync-providers/provider-manager.service';
import { SyncProviderId, SyncStatus } from '../../op-log/sync-providers/provider.const';
import {
  OperationSyncCapable,
  SyncProviderBase,
} from '../../op-log/sync-providers/provider.interface';
import {
  createSuperSyncProvider,
  SuperSyncPrivateCfg,
} from '../../op-log/sync-providers/super-sync/super-sync';
import { WrappedProviderService } from '../../op-log/sync-providers/wrapped-provider.service';
import { OperationLogSyncService } from '../../op-log/sync/operation-log-sync.service';
import { OperationWriteFlushService } from '../../op-log/sync/operation-write-flush.service';
import { SuperSyncStatusService } from '../../op-log/sync/super-sync-status.service';
import { SuperSyncWebSocketService } from '../../op-log/sync/super-sync-websocket.service';
import { SyncCycleGuardService } from '../../op-log/sync/sync-cycle-guard.service';
import { WsTriggeredDownloadService } from '../../op-log/sync/ws-triggered-download.service';
import { SyncConfigService } from './sync-config.service';
import { SyncIncompatibleVersionNoticeService } from './sync-incompatible-version-notice.service';
import { SyncUploadRejectionNoticeService } from './sync-upload-rejection-notice.service';
import { SyncWrapperService } from './sync-wrapper.service';
import { UserInputWaitStateService } from './user-input-wait-state.service';
import { WEB_JOURNAL_PROFILE, WebJournalProfile } from './web-journal-profile';
import {
  JournalArea,
  openJournalAreaStore,
  writeJournalArea,
} from './web-journal-profile-store';
import { webJournalSettingsProviders } from './web-journal-settings.service';

export const SUPER_SYNC = SyncProviderId.SuperSync;
export const WEBDAV = SyncProviderId.WebDAV;
const ENDPOINT = 'https://journal-sync.invalid';
const SUBJECT = 101;
const token = (version: number): string =>
  [
    'fixture',
    btoa(JSON.stringify({ userId: SUBJECT, version })).replace(/=+$/, ''),
    'signature',
  ].join('.');
export const PREVIOUS_PRIVATE = {
  accessToken: token(1),
  refreshToken: 'fixture-refresh',
  baseUrl: ENDPOINT,
  userName: '',
  password: '',
  syncFolderPath: '',
  encryptKey: 'fixture-encryption',
  isEncryptionEnabled: true,
  isTrackingPresenceEnabled: true,
} satisfies SuperSyncPrivateCfg &
  Record<'userName' | 'password' | 'syncFolderPath', string>;
export const CANDIDATE_PRIVATE = { ...PREVIOUS_PRIVATE, accessToken: token(2) };

export const PREVIOUS_PUBLIC: SyncConfig = {
  isEnabled: true,
  syncProvider: SUPER_SYNC,
  syncInterval: 300_000,
  isEncryptionEnabled: true,
  isCompressionEnabled: true,
  isManualSyncOnly: false,
  isUseSplitSyncFiles: false,
};
export const CANDIDATE_PUBLIC: SyncConfig = {
  ...PREVIOUS_PUBLIC,
  syncInterval: 120_000,
  isManualSyncOnly: true,
};
export const BOUND: JournalArea = {
  id: 'synthetic-profile',
  clean: false,
  endpoint: ENDPOINT,
  subject: SUBJECT,
  phase: 'active',
};
export const UNBOUND: JournalArea = {
  ...BOUND,
  endpoint: null,
  subject: null,
  phase: 'paused',
};

export const sameFields = (
  actual: object | null | undefined,
  expected: object,
): boolean =>
  actual != null &&
  Object.entries(expected).every(([key, value]) =>
    Object.is(Reflect.get(actual, key), value),
  );

export const exactFields = (
  actual: object | null | undefined,
  expected: object,
): boolean =>
  actual != null &&
  Object.keys(actual).length === Object.keys(expected).length &&
  sameFields(actual, expected);

const isSyncConfigUpdate = (
  action: Action,
): action is Action & { sectionKey: 'sync'; sectionCfg: Partial<SyncConfig> } =>
  action.type === updateGlobalConfigSection.type &&
  'sectionKey' in action &&
  action.sectionKey === 'sync';

const configEntry = (
  seq: number,
  sectionCfg: Partial<SyncConfig>,
): OperationLogEntry => ({
  seq,
  appliedAt: seq,
  source: 'local',
  op: {
    id: `config-${String(seq)}`,
    actionType: ActionType.GLOBAL_CONFIG_UPDATE_SECTION,
    entityType: 'GLOBAL_CONFIG',
    entityId: 'sync',
    opType: OpType.Update,
    payload: { actionPayload: { sectionKey: 'sync', sectionCfg }, entityChanges: [] },
    clientId: 'syntheticClient',
    vectorClock: { syntheticClient: seq },
    timestamp: seq,
    schemaVersion: 1,
  },
});

export class WebJournalSaveFixture {
  profile!: WebJournalProfile;
  providers!: SyncProviderManager;
  superSync!: ReturnType<typeof createSuperSyncProvider>;
  config!: GlobalConfigService;
  settings!: SyncConfigService;

  durablePublic = PREVIOUS_PUBLIC;
  readonly entries: OperationLogEntry[] = [];
  readonly statusChecks: ('previous' | 'candidate')[] = [];
  readonly fetchStatus: jasmine.Spy<typeof fetch>;
  beforeCandidateGlobalWrite?: () => Promise<void>;
  afterCandidateGlobalWrite?: () => void;

  private readonly _lockRequest = spyOn(navigator.locks, 'request');
  private _readTail!: jasmine.Spy<OperationLogStoreService['getUnsynced']>;
  private _readSnapshot!: jasmine.Spy<OperationLogStoreService['loadStateCache']>;
  private _readCursor!: jasmine.Spy<this['superSync']['getLastServerSeq']>;
  private _downloads!: jasmine.Spy<OperationLogSyncService['downloadRemoteOps']>;
  private _uploads!: jasmine.Spy<OperationLogSyncService['uploadPendingOps']>;
  private _getExchangeProvider!: jasmine.Spy<
    WrappedProviderService['getOperationSyncCapable']
  >;

  constructor() {
    this.fetchStatus = spyOn(globalThis, 'fetch').and.callFake(
      (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const request = new Request(input, init);
        const candidates = [PREVIOUS_PRIVATE, CANDIDATE_PRIVATE];
        const index = candidates.findIndex(
          ({ accessToken }) =>
            request.headers.get('Authorization') === `Bearer ${accessToken}`,
        );
        if (
          request.url !== `${ENDPOINT}/api/sync/status` ||
          request.method !== 'GET' ||
          index < 0
        ) {
          throw new Error('Unexpected request in a local Save test');
        }
        this.statusChecks.push(index === 0 ? 'previous' : 'candidate');
        return Promise.resolve(
          Response.json({
            latestSeq: 0,
            devicesOnline: 0,
            storageUsedBytes: 0,
            storageQuotaBytes: 4096,
          }),
        );
      },
    );
  }

  private async _flush(pending: Partial<SyncConfig>[]): Promise<void> {
    for (const patch of pending.splice(0)) {
      const isCandidate = patch.syncInterval === CANDIDATE_PUBLIC.syncInterval;
      if (isCandidate && this.beforeCandidateGlobalWrite) {
        await this.beforeCandidateGlobalWrite();
      }
      this.entries.push(configEntry(this.entries.length + 1, patch));
      this.durablePublic = { ...this.durablePublic, ...patch };
      if (isCandidate) this.afterCandidateGlobalWrite?.();
    }
  }

  async boot(owner = true): Promise<void> {
    this._lockRequest.and.callFake(
      <T>(
        _name: string,
        options: LockOptions | LockGrantedCallback<T>,
        callback?: LockGrantedCallback<T>,
      ): Promise<T> => {
        if (typeof options === 'function') return new Promise<never>(() => undefined);
        if (!callback) throw new Error('Missing lock callback');
        return Promise.resolve(
          callback(owner ? { name: 'test', mode: 'exclusive' } : null),
        );
      },
    );
    const webProviders = await webJournalSettingsProviders(true);
    const pending: Partial<SyncConfig>[] = [];
    const loaded = new BehaviorSubject(false);
    const stop = (): void => undefined;
    this.superSync = createSuperSyncProvider();
    const webdav = createWebdavProvider();
    this._readTail = jasmine
      .createSpy('getUnsynced')
      .and.callFake(() => Promise.resolve(this.entries.slice()));
    this._readSnapshot = jasmine.createSpy('loadStateCache').and.resolveTo(null);
    this._readCursor = spyOn(this.superSync, 'getLastServerSeq').and.callThrough();
    this._downloads = jasmine.createSpy('downloadRemoteOps');
    this._uploads = jasmine.createSpy('uploadPendingOps');
    this._getExchangeProvider = jasmine
      .createSpy('getOperationSyncCapable')
      .and.resolveTo(null);
    const snack = {
      open: jasmine.createSpy<SnackService['open']>('open'),
      hasPendingPersistentAction: () => false,
    } satisfies Pick<SnackService, 'open' | 'hasPendingPersistentAction'>;
    TestBed.configureTestingModule({
      providers: [
        provideStore(
          { [CONFIG_FEATURE_NAME]: globalConfigReducer },
          {
            initialState: {
              [CONFIG_FEATURE_NAME]: {
                ...DEFAULT_GLOBAL_CONFIG,
                sync: this.durablePublic,
              },
            },
            metaReducers: [
              (reduce) => (state, action) => {
                if (isSyncConfigUpdate(action)) {
                  pending.push(structuredClone(action.sectionCfg));
                }
                return reduce(state, action);
              },
            ],
          },
        ),
        ...webProviders,
        {
          provide: DataInitStateService,
          useValue: { isAllDataLoadedInitially$: loaded },
        },
        {
          provide: OperationLogStoreService,
          useValue: {
            getLatestFullStateOp: () => Promise.resolve(undefined),
            getLastSeq: () => Promise.resolve(this.entries.length),
            getOpsAfterSeq: (seq: number) => Promise.resolve(this.entries.slice(seq)),
            getUnsynced: this._readTail,
            loadStateCache: this._readSnapshot,
            getVectorClockEntry: () => {
              const latest = this.entries.at(-1);
              return Promise.resolve(
                latest
                  ? { clock: latest.op.vectorClock, lastUpdate: latest.appliedAt }
                  : null,
              );
            },
          },
        },
        {
          provide: OperationWriteFlushService,
          useValue: { flushPendingWrites: () => this._flush(pending) },
        },
        {
          provide: OperationCaptureService,
          useValue: { hasUnrecoveredPersistFailure: () => false },
        },
        { provide: SnackService, useValue: snack },
        { provide: TranslateService, useValue: {} },
        { provide: MatDialog, useValue: { openDialogs: [] } },
        { provide: ReminderService, useValue: {} },
        { provide: SyncIncompatibleVersionNoticeService, useValue: {} },
        { provide: SyncUploadRejectionNoticeService, useValue: {} },
        {
          provide: UserInputWaitStateService,
          useValue: { isWaitingForUserInput$: of(false) },
        },
        {
          provide: SuperSyncStatusService,
          useValue: { hasNoPendingOps: signal(false), isConfirmedInSync: signal(false) },
        },
        {
          provide: SuperSyncWebSocketService,
          useValue: { isConnected: signal(false), disconnect: stop },
        },
        { provide: WsTriggeredDownloadService, useValue: { stop } },
        { provide: TrackingPresenceService, useValue: { stop: () => Promise.resolve() } },
        { provide: RemoteTrackingAndroidNotifierService, useValue: { stop } },
        {
          provide: OperationLogSyncService,
          useValue: {
            hasSyncedOps: () =>
              Promise.resolve(this.entries.some((entry) => entry.syncedAt != null)),
            downloadRemoteOps: this._downloads,
            uploadPendingOps: this._uploads,
          },
        },
        {
          provide: WrappedProviderService,
          useValue: { getOperationSyncCapable: this._getExchangeProvider },
        },
      ],
    });
    this.profile = TestBed.inject(WEB_JOURNAL_PROFILE);
    const resume = spyOn(this.profile, 'resume').and.callThrough();
    this.providers = TestBed.inject(SyncProviderManager);
    // Select fresh, actual providers instead of the production module's shared instances.
    const providersById = new Map<SyncProviderId, typeof this.superSync | typeof webdav>([
      [SUPER_SYNC, this.superSync],
      [WEBDAV, webdav],
    ]);
    spyOn(this.providers, 'getProviderById').and.callFake((id: SyncProviderId) => {
      return Promise.resolve(
        providersById.get(id) as SyncProviderBase<SyncProviderId> | undefined,
      );
    });
    this.config = TestBed.inject(GlobalConfigService);
    this.settings = TestBed.inject(SyncConfigService);
    loaded.next(true);
    if (resume.calls.any()) await resume.calls.mostRecent().returnValue;
    await this.providers.getProviderConfig(SUPER_SYNC);
  }

  async seed(area: JournalArea): Promise<void> {
    const db = await openJournalAreaStore();
    await writeJournalArea(db, area);
    db.close();
    if (area.subject !== null) {
      await createSuperSyncProvider().privateCfg.setComplete(PREVIOUS_PRIVATE);
    }
  }

  async expectPaused(): Promise<void> {
    expect(this.profile.canExchange).toBeFalse();
    expect(await firstValueFrom(this.providers.isProviderReady$)).toBeFalse();
    expect(this.providers.getActiveProvider()?.id ?? null).toBeNull();
    const guard = TestBed.inject(SyncCycleGuardService);
    const enteredCycle = guard.tryBegin();
    expect(enteredCycle).toBeFalse();
    if (enteredCycle) guard.end();
    expect(await TestBed.inject(SyncWrapperService).sync(true)).toBe('HANDLED_ERROR');
    expect(this._getExchangeProvider.calls.count()).toBe(0);
    expect(this._downloads.calls.count()).toBe(0);
    expect(this._uploads.calls.count()).toBe(0);
    expect(this._readTail.calls.count())
      .withContext('pending operations remain local')
      .toBe(0);
    expect(this._readSnapshot.calls.count())
      .withContext('the snapshot is not selected')
      .toBe(0);
    expect(this._readCursor.calls.count())
      .withContext('the cursor is not read for exchange')
      .toBe(0);
  }

  async expectOrdinaryWebdavSync(): Promise<void> {
    const provider = this.providers.getActiveProvider();
    const adapter = jasmine.createSpyObj<OperationSyncCapable>('WebDAV adapter', [
      'downloadOps',
      'uploadOps',
    ]);
    this._getExchangeProvider.and.resolveTo(adapter);
    this._downloads.and.resolveTo({ kind: 'no_new_ops' });
    this._uploads.and.resolveTo({
      kind: 'completed',
      uploadedCount: 0,
      piggybackedOpsCount: 0,
      localWinOpsCreated: 0,
      permanentRejectionCount: 0,
      hasMorePiggyback: false,
      rejectedOps: [],
    });
    expect(await TestBed.inject(SyncWrapperService).sync(true)).toBe(SyncStatus.InSync);
    expect(this._getExchangeProvider).toHaveBeenCalledOnceWith(provider, {
      fenceEpoch: this.providers.syncEpoch,
    });
    expect(this._downloads).toHaveBeenCalledTimes(1);
    expect(this._uploads).toHaveBeenCalledTimes(1);
    expect(this._readCursor.calls.count()).withContext('SuperSync cursor reads').toBe(0);
  }
}
