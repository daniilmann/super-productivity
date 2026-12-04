import { TestBed } from '@angular/core/testing';
import { provideStore, Store } from '@ngrx/store';
import { BehaviorSubject, filter, firstValueFrom, take } from 'rxjs';
import { DataInitStateService } from '../../core/data-init/data-init-state.service';
import { ClientIdService } from '../../core/util/client-id.service';
import { DEFAULT_GLOBAL_CONFIG } from '../../features/config/default-global-config.const';
import { SyncConfig } from '../../features/config/global-config.model';
import { updateGlobalConfigSection } from '../../features/config/store/global-config.actions';
import {
  CONFIG_FEATURE_NAME,
  globalConfigReducer,
  selectConfigFeatureState,
} from '../../features/config/store/global-config.reducer';
import {
  initialTaskState,
  TASK_FEATURE_NAME,
  taskReducer,
} from '../../features/tasks/store/task.reducer';
import { loadAllDataFailureGuardMetaReducer } from '../../op-log/apply/load-all-data-failure-guard.meta-reducer';
import { BackupService } from '../../op-log/backup/backup.service';
import { StateSnapshotService } from '../../op-log/backup/state-snapshot.service';
import { OperationCaptureService } from '../../op-log/capture/operation-capture.service';
import type { UploadOutcome } from '../../op-log/core/types/sync-results.types';
import { OperationLogStoreService } from '../../op-log/persistence/operation-log-store.service';
import { SyncCredentialStore } from '../../op-log/sync-providers/credential-store.service';
import { FileBasedSyncAdapterService } from '../../op-log/sync-providers/file-based/file-based-sync-adapter.service';
import { SyncProviderId, SyncStatus } from '../../op-log/sync-providers/provider.const';
import { SyncProviderManager } from '../../op-log/sync-providers/provider-manager.service';
import {
  FileSyncProvider,
  OperationSyncCapable,
} from '../../op-log/sync-providers/provider.interface';
import { OperationLogSyncService } from '../../op-log/sync/operation-log-sync.service';
import { OperationWriteFlushService } from '../../op-log/sync/operation-write-flush.service';
import { SyncCycleGuardService } from '../../op-log/sync/sync-cycle-guard.service';
import { createValidAppData } from '../../op-log/validation/state-validity-test-utils';
import {
  gate,
  pluginUpsert,
} from '../../plugins/testing/journal-profile-adapter.fixtures.fork.spec';
import { loadAllData } from '../../root-store/meta/load-all-data.action';
import { BackgroundSyncSchedulerService } from './background-sync-scheduler.service';
import { SyncTriggerService } from './sync-trigger.service';
import { SYNC_MIN_INTERVAL } from './sync.const';
import { SyncWrapperService } from './sync-wrapper.service';
import { WEB_JOURNAL_PROFILE, WebJournalProfile } from './web-journal-profile';
import { openJournalAreaStore, writeJournalArea } from './web-journal-profile-store';
import { ordinaryExchangeLeafProviders } from './web-journal-ordinary-exchange.fixtures.fork.spec';
import { webJournalSettingsProviders } from './web-journal-settings.service';

const LOCAL_FILE = SyncProviderId.LocalFile;
const CLIENT = 'A_journalLocal';
const CURSOR = 'super_sync_last_server_seq_journal-ordinary-fixture';
const LOCAL_SYNC: SyncConfig = {
  ...DEFAULT_GLOBAL_CONFIG.sync,
  isEnabled: true,
  syncProvider: LOCAL_FILE,
  isEncryptionEnabled: false,
  isManualSyncOnly: false,
  syncInterval: 300_000,
};
const RESTORED_SYNC: SyncConfig = {
  ...LOCAL_SYNC,
  isEnabled: false,
  syncProvider: null,
  isEncryptionEnabled: true,
  isManualSyncOnly: true,
  syncInterval: 120_000,
  isCompressionEnabled: !LOCAL_SYNC.isCompressionEnabled,
};
const LOCAL_FOLDER = { syncFolderPath: '/synthetic-sync' };
const NO_UPLOAD = {
  kind: 'completed',
  uploadedCount: 0,
  piggybackedOpsCount: 0,
  localWinOpsCreated: 0,
  permanentRejectionCount: 0,
  hasMorePiggyback: false,
  rejectedOps: [],
} satisfies UploadOutcome;

describe('ordinary journal profile exchange', () => {
  let profile: WebJournalProfile;
  let provider: FileSyncProvider<SyncProviderId.LocalFile>;
  let providers: SyncProviderManager;
  let wrapper: SyncWrapperService;
  let scheduler: BackgroundSyncSchedulerService;
  let initialGate: BehaviorSubject<boolean>;
  let download: jasmine.Spy<OperationLogSyncService['downloadRemoteOps']>;
  let upload: jasmine.Spy<OperationLogSyncService['uploadPendingOps']>;
  let store: Store;
  let log: OperationLogStoreService;
  let clientId: ClientIdService;
  let onApplyBackup: () => void;

  beforeEach(async () => {
    const db = await openJournalAreaStore();
    await writeJournalArea(db, {
      id: 'synthetic-profile',
      clean: true,
      endpoint: null,
      subject: null,
      phase: 'paused',
    });
    db.close();
    const requestLock = navigator.locks.request.bind(navigator.locks);
    spyOn(navigator.locks, 'request').and.callFake(
      <T>(
        name: string,
        options: LockOptions | LockGrantedCallback<T>,
        callback?: LockGrantedCallback<T>,
      ): Promise<T> => {
        if (name === 'sup-journal-profile-owner' && callback) {
          return Promise.resolve(callback({ name, mode: 'exclusive' }));
        }
        if (typeof options === 'function') return requestLock(name, options);
        if (!callback) throw new Error('Missing lock callback');
        return requestLock(name, options, callback);
      },
    );
    const webProviders = await webJournalSettingsProviders(true);

    const privateCfg = new SyncCredentialStore(LOCAL_FILE);
    await privateCfg.setComplete(LOCAL_FOLDER);
    provider = {
      id: LOCAL_FILE,
      privateCfg,
      maxConcurrentRequests: 1,
      isReady: () => Promise.resolve(true),
      setPrivateCfg: (cfg) => privateCfg.setComplete(cfg),
      getFileRev: jasmine.createSpy('unexpected file read'),
      downloadFile: jasmine.createSpy('unexpected file download'),
      uploadFile: jasmine.createSpy('unexpected file upload'),
      removeFile: jasmine.createSpy('unexpected file removal'),
    };
    const adapter = jasmine.createSpyObj<OperationSyncCapable>('local file adapter', [
      'downloadOps',
      'uploadOps',
    ]);
    download =
      jasmine.createSpy<OperationLogSyncService['downloadRemoteOps']>('download');
    download.and.resolveTo({ kind: 'no_new_ops' });
    upload = jasmine.createSpy<OperationLogSyncService['uploadPendingOps']>('upload');
    upload.and.resolveTo(NO_UPLOAD);

    initialGate = new BehaviorSubject(false);
    const loaded = new BehaviorSubject(false);
    onApplyBackup = () => undefined;
    TestBed.configureTestingModule({
      providers: [
        provideStore(
          {
            [CONFIG_FEATURE_NAME]: globalConfigReducer,
            [TASK_FEATURE_NAME]: taskReducer,
          },
          {
            initialState: {
              [CONFIG_FEATURE_NAME]: { ...DEFAULT_GLOBAL_CONFIG, sync: LOCAL_SYNC },
              [TASK_FEATURE_NAME]: initialTaskState,
            },
            metaReducers: [
              loadAllDataFailureGuardMetaReducer,
              (reduce) => (state, action) => {
                if (action.type === loadAllData.type) onApplyBackup();
                return reduce(state, action);
              },
            ],
          },
        ),
        ...webProviders,
        {
          provide: DataInitStateService,
          useValue: { isAllDataLoadedInitially$: loaded.pipe(filter(Boolean), take(1)) },
        },
        {
          provide: SyncTriggerService,
          useValue: {
            initialSyncGateOpen$: initialGate,
            isInitialSyncDoneSync: () => initialGate.value,
          },
        },
        {
          provide: FileBasedSyncAdapterService,
          useValue: { createAdapter: () => adapter },
        },
        {
          provide: OperationLogSyncService,
          useValue: {
            hasSyncedOps: () => Promise.resolve(true),
            downloadRemoteOps: download,
            uploadPendingOps: upload,
          },
        },
        ...ordinaryExchangeLeafProviders(),
        {
          provide: StateSnapshotService,
          useValue: {
            getStateSnapshotAsync: () =>
              Promise.resolve(
                createValidAppData({
                  globalConfig: { ...DEFAULT_GLOBAL_CONFIG, sync: LOCAL_SYNC },
                }),
              ),
          },
        },
        {
          provide: OperationWriteFlushService,
          useValue: { flushPendingWrites: () => Promise.resolve() },
        },
        {
          provide: OperationCaptureService,
          useValue: { hasUnrecoveredPersistFailure: () => false },
        },
      ],
    });
    profile = TestBed.inject(WEB_JOURNAL_PROFILE);
    const resume = spyOn(profile, 'resume').and.callThrough();
    providers = TestBed.inject(SyncProviderManager);
    spyOn(providers, 'getProviderById').and.callFake((id) =>
      Promise.resolve(id === LOCAL_FILE ? provider : undefined),
    );
    spyOn(providers, 'getLastSyncedProviderId').and.returnValue(LOCAL_FILE);
    spyOn(providers, 'setLastSyncedProviderId');
    loaded.next(true);
    await resume.calls.all().at(-1)?.returnValue;
    await firstValueFrom(providers.isProviderReady$.pipe(filter(Boolean)));
    store = TestBed.inject<Store>(Store);
    log = TestBed.inject(OperationLogStoreService);
    clientId = TestBed.inject(ClientIdService);
    await clientId.persistClientId(CLIENT);
    wrapper = TestBed.inject(SyncWrapperService);
    scheduler = TestBed.inject(BackgroundSyncSchedulerService);
  });

  afterEach(() => {
    localStorage.removeItem(CURSOR);
  });

  const seedRecovery = async (): Promise<string> => {
    await log.appendWithVectorClockOverwrite(
      {
        ...pluginUpsert('synthetic-entry', 'before restore'),
        clientId: CLIENT,
        vectorClock: { [CLIENT]: 4 },
      },
      'local',
    );
    const { backupId } = await log.saveImportBackup(
      createValidAppData({
        globalConfig: { ...DEFAULT_GLOBAL_CONFIG, sync: RESTORED_SYNC },
      }),
    );
    localStorage.setItem(CURSOR, '42');
    return backupId;
  };

  const expectRestored = async (): Promise<void> => {
    const entries = await log.getOpsAfterSeq(0);
    expect<string[]>(entries.map(({ op }) => op.opType)).toEqual(['BACKUP_IMPORT']);
    const newClientId = await clientId.loadClientId();
    const entry = entries.at(0);
    if (!entry || !newClientId) throw new Error('Missing restored baseline');
    expect(newClientId).not.toBe(CLIENT);
    expect(await clientId.loadCommittedClientId()).toBe(newClientId);
    expect(entry.op.clientId).toBe(newClientId);
    expect(entry.op.vectorClock).toEqual({ [newClientId]: 1 });
    expect(await log.getVectorClock()).toEqual(entry.op.vectorClock);
    expect(await log.loadStateCache()).toEqual(
      jasmine.objectContaining({
        lastAppliedOpSeq: entry.seq,
        vectorClock: entry.op.vectorClock,
      }),
    );
    expect(localStorage.getItem(CURSOR)).toBeNull();
    expect(store.selectSignal(selectConfigFeatureState)().sync).toEqual({
      ...LOCAL_SYNC,
      isCompressionEnabled: RESTORED_SYNC.isCompressionEnabled,
    });
    expect(await new SyncCredentialStore(LOCAL_FILE).load()).toEqual(LOCAL_FOLDER);
  };

  it('runs an ordinary queued sync once when the initial gate opens without a profile pause', async () => {
    const settled = firstValueFrom(scheduler.settled$);
    scheduler.request();
    expect(download).not.toHaveBeenCalled();
    initialGate.next(true);
    await settled;
    expect(download).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it('retires a queued event at the same-profile pause and runs a fresh event after publication', async () => {
    const sync = spyOn(wrapper, 'sync').and.callThrough();
    const cycle = TestBed.inject(SyncCycleGuardService);
    const publishing = gate();
    const release = gate();
    scheduler.request();
    expect(sync).not.toHaveBeenCalled();

    const save = profile.save({
      drain: () => cycle.waitUntilFree(1000),
      savePublicAndOrdinary: async (assertCurrent) => {
        publishing.release();
        await release.promise;
        assertCurrent();
        store.dispatch(
          updateGlobalConfigSection({
            sectionKey: 'sync',
            sectionCfg: { syncInterval: 180_000 },
          }),
        );
      },
      prepare: () => Promise.reject(new Error('Unexpected staged save')),
      stage: () => Promise.reject(new Error('Unexpected staged save')),
      restore: () => Promise.reject(new Error('Unexpected rollback')),
    });
    await Promise.race([publishing.promise, save]);
    expect(providers.getActiveProvider()).toBeNull();
    expect(sync).not.toHaveBeenCalled();
    release.release();
    expect(await save).toBeTrue();
    expect(providers.getActiveProvider()).toBe(provider);
    expect(store.selectSignal(selectConfigFeatureState)().sync.syncInterval).toBe(
      180_000,
    );

    initialGate.next(true);
    // Opening the gate drains the scheduler in a microtask.
    await Promise.resolve();
    expect(sync).withContext('event queued before the pause').not.toHaveBeenCalled();
    await sync.calls.all().at(-1)?.returnValue;
    expect(download).withContext('stale download').not.toHaveBeenCalled();
    expect(upload).withContext('stale upload').not.toHaveBeenCalled();

    const settled = firstValueFrom(scheduler.settled$);
    const downloads = download.calls.count();
    const uploads = upload.calls.count();
    const now = performance.now();
    spyOn(performance, 'now').and.returnValue(now + SYNC_MIN_INTERVAL + 1);
    scheduler.request();
    await settled;
    expect(download).toHaveBeenCalledTimes(downloads + 1);
    expect(upload).toHaveBeenCalledTimes(uploads + 1);
  });

  it('restores a local recovery point and preserves device settings without overlapping sync', async () => {
    const backupId = await seedRecovery();
    expect(
      await TestBed.inject(BackupService).restoreImportBackupById(backupId),
    ).toBeTrue();
    await expectRestored();
  });

  it('drains an already started exchange before replacing state and keeps exchange closed through apply', async () => {
    const backupId = await seedRecovery();
    const syncStarted = gate();
    const finishSync = gate();
    const replacing = gate();
    const finishReplacement = gate();
    const order: string[] = [];
    download.and.callFake(async () => {
      syncStarted.release();
      await finishSync.promise;
      return { kind: 'no_new_ops' };
    });
    upload.and.callFake(async () => {
      order.push('upload');
      expect(await clientId.loadCommittedClientId()).toBe(CLIENT);
      return NO_UPLOAD;
    });
    const replace = log.runDestructiveStateReplacement.bind(log);
    spyOn(log, 'runDestructiveStateReplacement').and.callFake(async (options) => {
      order.push('replace');
      replacing.release();
      await finishReplacement.promise;
      await replace(options);
    });
    onApplyBackup = () => {
      order.push('apply');
      expect(providers.getActiveProvider())
        .withContext('exchange during apply')
        .toBeNull();
      expect(localStorage.getItem(CURSOR)).withContext('cursor at apply').toBeNull();
    };
    const readiness: boolean[] = [];
    const paused = gate();
    const subscription = providers.isProviderReady$.subscribe((ready) => {
      readiness.push(ready);
      if (!ready) {
        paused.release();
      } else if (readiness.length > 1) {
        order.push('publish');
      }
    });
    const sync = wrapper.sync(true);
    try {
      await Promise.race([syncStarted.promise, sync]);
      const restore = TestBed.inject(BackupService).restoreImportBackupById(backupId);
      await Promise.race([paused.promise, replacing.promise, restore]);
      expect(order).withContext('replacement while the old cycle is running').toEqual([]);
      expect(providers.getActiveProvider())
        .withContext('exchange while draining')
        .toBeNull();
      finishSync.release();
      expect(await sync).toBe(SyncStatus.InSync);
      await Promise.race([replacing.promise, restore]);
      expect(providers.getActiveProvider())
        .withContext('exchange during replacement')
        .toBeNull();
      expect(await clientId.loadCommittedClientId()).toBe(CLIENT);
      expect(localStorage.getItem(CURSOR)).toBe('42');
      finishReplacement.release();
      expect(await restore).toBeTrue();
      expect(order).toEqual(['upload', 'replace', 'apply', 'publish']);
      expect(readiness).toEqual([true, false, true]);
      await expectRestored();
      upload.and.resolveTo(NO_UPLOAD);
      expect(await wrapper.sync(true)).toBe(SyncStatus.InSync);
      expect(download).toHaveBeenCalledTimes(2);
      expect(upload).toHaveBeenCalledTimes(2);
    } finally {
      finishSync.release();
      finishReplacement.release();
      subscription.unsubscribe();
    }
  });
});
