import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { BackupService } from './backup.service';
import { ImexViewService } from '../../imex/imex-meta/imex-view.service';
import { StateSnapshotService } from './state-snapshot.service';
import { OperationLogStoreService } from '../persistence/operation-log-store.service';
import { OperationWriteFlushService } from '../sync/operation-write-flush.service';
import { LockService } from '../sync/lock.service';
import { TaskTimeSyncService } from '../../features/tasks/task-time-sync.service';
import { WORKLOG_EXPORT_DEFAULTS } from '../../features/work-context/work-context.const';
describe('BackupService', () => {
  let service: BackupService;
  let mockStore: jasmine.SpyObj<Store>;
  let mockImexViewService: jasmine.SpyObj<ImexViewService>;
  let mockStateSnapshotService: jasmine.SpyObj<StateSnapshotService>;
  let mockOpLogStore: jasmine.SpyObj<OperationLogStoreService>;
  let mockOperationWriteFlushService: jasmine.SpyObj<OperationWriteFlushService>;
  let mockLockService: jasmine.SpyObj<LockService>;
  const backupRef = { backupId: 'backup-123', savedAt: 123 };
  let mockTaskTimeSyncService: jasmine.SpyObj<TaskTimeSyncService>;

  const createMinimalValidBackup = (): Parameters<
    BackupService['importCompleteBackup']
  >[0] =>
    ({
      task: { ids: [], entities: {}, currentTaskId: null, selectedTaskId: null },
      project: {
        ids: ['INBOX_PROJECT'],
        entities: {
          INBOX_PROJECT: {
            id: 'INBOX_PROJECT',
            title: 'Inbox',
            taskIds: [],
            backlogTaskIds: [],
            noteIds: [],
            isHiddenFromMenu: false,
            isArchived: false,
            advancedCfg: { worklogExportSettings: { ...WORKLOG_EXPORT_DEFAULTS } },
          },
        },
      },
      tag: {
        ids: ['TODAY'],
        entities: {
          TODAY: {
            id: 'TODAY',
            title: 'Today',
            taskIds: [],
            icon: 'wb_sunny',
            advancedCfg: { worklogExportSettings: { ...WORKLOG_EXPORT_DEFAULTS } },
          },
        },
      },
      globalConfig: {
        misc: { isDisableInitialDialog: true },
        sync: { isEnabled: false, syncProvider: null },
      },
      note: { ids: [], entities: {}, todayOrder: [] },
      simpleCounter: { ids: [], entities: {} },
      taskRepeatCfg: { ids: [], entities: {} },
      metric: { ids: [], entities: {} },
      planner: { days: {} },
      issueProvider: { ids: [], entities: {} },
      boards: { boardCfgs: [] },
      menuTree: { tagTree: [], projectTree: [] },
      timeTracking: { project: {}, tag: {} },
      reminders: [],
      pluginMetadata: [],
      pluginUserData: [],
    }) as unknown as Parameters<BackupService['importCompleteBackup']>[0];

  beforeEach(() => {
    mockStore = jasmine.createSpyObj<Store>('Store', ['dispatch']);
    mockImexViewService = jasmine.createSpyObj<ImexViewService>('ImexViewService', [
      'setDataImportInProgress',
    ]);
    mockStateSnapshotService = jasmine.createSpyObj<StateSnapshotService>(
      'StateSnapshotService',
      [
        'getAllSyncModelDataFromStore',
        'getAllSyncModelDataFromStoreAsync',
        'getStateSnapshotAsync',
      ],
    );
    mockOpLogStore = jasmine.createSpyObj<OperationLogStoreService>(
      'OperationLogStoreService',
      [
        'saveImportBackup',
        'pruneImportBackups',
        'loadImportBackup',
        'loadImportBackupById',
        'clearImportBackup',
        'runDestructiveStateReplacement',
        'loadStateCache',
        'getOpsAfterSeq',
      ],
    );
    mockOperationWriteFlushService = jasmine.createSpyObj<OperationWriteFlushService>(
      'OperationWriteFlushService',
      ['flushPendingWrites'],
    );
    mockLockService = jasmine.createSpyObj<LockService>('LockService', ['request']);
    mockTaskTimeSyncService = jasmine.createSpyObj<TaskTimeSyncService>(
      'TaskTimeSyncService',
      ['clear'],
    );

    // Default mock returns
    mockStateSnapshotService.getStateSnapshotAsync.and.resolveTo(
      createMinimalValidBackup() as unknown as Parameters<
        StateSnapshotService['getStateSnapshotAsync'] extends (
          ...args: never[]
        ) => Promise<infer T>
          ? (arg: T) => void
          : never
      >[0],
    );
    mockOpLogStore.saveImportBackup.and.resolveTo(backupRef);
    mockOpLogStore.loadImportBackup.and.resolveTo(null);
    mockOpLogStore.clearImportBackup.and.resolveTo();
    mockOpLogStore.runDestructiveStateReplacement.and.resolveTo();
    mockOperationWriteFlushService.flushPendingWrites.and.resolveTo();
    mockLockService.request.and.callFake(async (_lockName, fn) => fn());

    TestBed.configureTestingModule({
      providers: [
        BackupService,
        { provide: Store, useValue: mockStore },
        { provide: ImexViewService, useValue: mockImexViewService },
        { provide: StateSnapshotService, useValue: mockStateSnapshotService },
        { provide: OperationLogStoreService, useValue: mockOpLogStore },
        {
          provide: OperationWriteFlushService,
          useValue: mockOperationWriteFlushService,
        },
        { provide: LockService, useValue: mockLockService },
        { provide: TaskTimeSyncService, useValue: mockTaskTimeSyncService },
      ],
    });

    service = TestBed.inject(BackupService);
  });

  it('refuses legacy startup import when a task was written during the wait', async () => {
    mockOpLogStore.loadStateCache.and.resolveTo(null);
    mockOpLogStore.getOpsAfterSeq.and.resolveTo([
      { source: 'local', op: {} },
    ] as unknown as Awaited<ReturnType<OperationLogStoreService['getOpsAfterSeq']>>);
    await expectAsync(
      service.importCompleteBackup(
        createMinimalValidBackup(),
        true,
        true,
        true,
        false,
        undefined,
        true,
        true,
      ),
    ).toBeRejected();
    expect(mockOpLogStore.runDestructiveStateReplacement.calls.count()).toBe(0);
    expect(mockTaskTimeSyncService.clear.calls.count()).toBe(0);
  });

  it('allows one legacy import when the only pending operation creates an example', async () => {
    mockOpLogStore.loadStateCache.and.resolveTo(null);
    mockOpLogStore.getOpsAfterSeq.and.resolveTo([
      {
        source: 'local',
        op: {
          actionType: '[Task Shared] addTask',
          opType: 'CRT',
          entityType: 'TASK',
          payload: { actionPayload: { isExampleTask: true }, entityChanges: [] },
        },
      },
    ] as unknown as Awaited<ReturnType<OperationLogStoreService['getOpsAfterSeq']>>);
    await service.importCompleteBackup(
      createMinimalValidBackup(),
      true,
      true,
      true,
      false,
      undefined,
      true,
      true,
    );
    expect(mockOpLogStore.runDestructiveStateReplacement.calls.count()).toBe(1);
  });
});
