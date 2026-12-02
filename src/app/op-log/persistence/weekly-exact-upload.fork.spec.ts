import { TestBed } from '@angular/core/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { TranslateService } from '@ngx-translate/core';
import { LocalDraftService } from '../../core/draft/local-draft.service';
import { SnackService } from '../../core/snack/snack.service';
import { ClientIdService } from '../../core/util/client-id.service';
import { DEFAULT_TASK } from '../../features/tasks/task.model';
import { getProductWeek } from '../../features/tasks/weekly-planning/week-calendar';
import {
  activeLifecycleChanges,
  type WeeklyActiveOutcome,
} from '../../features/tasks/weekly-planning/weekly-active-outcome';
import {
  getWeeklyToken,
  prepareWeeklyTransition,
} from '../../features/tasks/weekly-planning/weekly-task-state';
import { ReceiptStore, sha256 } from '../../plugins/save-confirmation/receipt-store';
import { composeId } from '../../plugins/util/plugin-persistence-key.util';
import { uuidv7 } from '../../util/uuid-v7';
import { HydrationStateService } from '../apply/hydration-state.service';
import { OperationApplierService } from '../apply/operation-applier.service';
import { BackupService } from '../backup/backup.service';
import { StateSnapshotService } from '../backup/state-snapshot.service';
import { OperationLogEffects } from '../capture/operation-log.effects';
import { ActionType, OpType, type Operation } from '../core/operation.types';
import { SyncProviderManager } from '../sync-providers/provider-manager.service';
import type { OperationSyncCapable } from '../sync-providers/provider.interface';
import { OperationEncryptionService } from '../sync/operation-encryption.service';
import { OperationLogDownloadService } from '../sync/operation-log-download.service';
import { OperationLogSyncService } from '../sync/operation-log-sync.service';
import { OperationLogUploadService } from '../sync/operation-log-upload.service';
import { OperationWriteFlushService } from '../sync/operation-write-flush.service';
import { RejectedOpsHandlerService } from '../sync/rejected-ops-handler.service';
import { RemoteOpsProcessingService } from '../sync/remote-ops-processing.service';
import { ServerMigrationService } from '../sync/server-migration.service';
import { SuperSyncStatusService } from '../sync/super-sync-status.service';
import { SyncImportConflictCoordinatorService } from '../sync/sync-import-conflict-coordinator.service';
import { SyncImportConflictGateService } from '../sync/sync-import-conflict-gate.service';
import { VectorClockService } from '../sync/vector-clock.service';
import { RepairSyncContextService } from '../validation/repair-sync-context.service';
import { ValidateStateService } from '../validation/validate-state.service';
import { OperationLogStoreService } from './operation-log-store.service';
import { SchemaMigrationService } from './schema-migration.service';
import { SyncHydrationService } from './sync-hydration.service';
import { fingerprintWeeklyActiveOutcome } from './weekly-exact-upload';

const CLIENT = 'B_weeklyExactUpload';
const PLUGIN_ENTITY = composeId('weekly-upload-control', 'sample');
const PLUGIN_DATA = '{"value":"synthetic"}';
const ACCEPTED_AT = Date.UTC(2026, 10, 30, 12);

const prepareWeeklyOp = (): { op: Operation; outcome: WeeklyActiveOutcome } => {
  const task = { ...DEFAULT_TASK, id: 'synthetic-task', projectId: 'synthetic-project' };
  const opId = uuidv7();
  const transition = prepareWeeklyTransition(
    task,
    { kind: 'plan', week: getProductWeek(ACCEPTED_AT) },
    {
      expectedToken: getWeeklyToken(task, 'active'),
      operation: { opId, clientId: CLIENT },
      requestId: uuidv7(),
      kind: 'manual',
      time: {
        nowUtc: ACCEPTED_AT,
        interval: { lowerUtc: ACCEPTED_AT, upperUtc: ACCEPTED_AT },
      },
    },
  );
  if (!transition.ok || !transition.value.fields.weeklyPlanning) {
    throw new Error('Expected to plan the synthetic active task');
  }
  const { fields } = transition.value;
  const outcome: WeeklyActiveOutcome = {
    ...transition.value,
    kind: 'plan',
    origin: 'manual',
    fields: { ...fields, weeklyPlanning: transition.value.fields.weeklyPlanning },
  };
  return {
    outcome,
    op: {
      id: opId,
      actionType: ActionType.TASK_SHARED_UPDATE,
      entityType: 'TASK',
      entityId: task.id,
      entityIds: [task.id],
      opType: OpType.Update,
      payload: {
        actionPayload: {
          task: { id: task.id, changes: activeLifecycleChanges(outcome.fields) },
          weeklyOutcome: outcome,
        },
        entityChanges: [],
      },
      clientId: CLIENT,
      vectorClock: { [CLIENT]: 1 },
      timestamp: ACCEPTED_AT,
      schemaVersion: 1,
    },
  };
};

const pluginOp = (): Operation => ({
  id: uuidv7(),
  actionType: ActionType.PLUGIN_UPSERT_USER_DATA,
  entityType: 'PLUGIN_USER_DATA',
  entityId: PLUGIN_ENTITY,
  opType: OpType.Update,
  payload: {
    actionPayload: { pluginUserData: { id: PLUGIN_ENTITY, data: PLUGIN_DATA } },
    entityChanges: [],
  },
  clientId: CLIENT,
  vectorClock: { [CLIENT]: 2 },
  timestamp: ACCEPTED_AT,
  schemaVersion: 1,
});

describe('Weekly exact upload acknowledgement', () => {
  let journal: OperationLogStoreService;
  let provider: jasmine.SpyObj<OperationSyncCapable>;
  let assertSyncEpochUnchanged: jasmine.Spy<
    SyncProviderManager['assertSyncEpochUnchanged']
  >;

  beforeEach(async () => {
    assertSyncEpochUnchanged = jasmine.createSpy('assertSyncEpochUnchanged');
    TestBed.configureTestingModule({
      providers: [
        provideMockStore(),
        ...[
          BackupService,
          HydrationStateService,
          LocalDraftService,
          OperationApplierService,
          OperationEncryptionService,
          OperationLogDownloadService,
          RemoteOpsProcessingService,
          RepairSyncContextService,
          SchemaMigrationService,
          ServerMigrationService,
          SnackService,
          StateSnapshotService,
          SyncHydrationService,
          SyncImportConflictCoordinatorService,
          SyncImportConflictGateService,
          TranslateService,
          ValidateStateService,
          VectorClockService,
        ].map((token) => ({ provide: token, useValue: {} })),
        {
          provide: OperationLogEffects,
          useValue: { processDeferredActions: () => Promise.resolve() },
        },
        {
          provide: OperationWriteFlushService,
          useValue: { flushPendingWrites: () => Promise.resolve() },
        },
        {
          provide: SuperSyncStatusService,
          useValue: {
            updatePendingOpsStatus: jasmine.createSpy('updatePendingOpsStatus'),
          },
        },
        {
          provide: SyncProviderManager,
          useValue: { assertSyncEpochUnchanged },
        },
        {
          provide: RejectedOpsHandlerService,
          useValue: {
            handleRejectedOps: () =>
              Promise.resolve({
                kind: 'completed',
                mergedOpsCreated: 0,
                permanentRejectionCount: 0,
              }),
          },
        },
      ],
    });
    journal = TestBed.inject(OperationLogStoreService);
    await journal.init();
    await TestBed.inject(ClientIdService).persistClientId(CLIENT);
    provider = jasmine.createSpyObj<OperationSyncCapable>(
      'synthetic SuperSync transport',
      ['getLastServerSeq', 'setLastServerSeq', 'uploadOps'],
      { supportsOperationSync: true, providerMode: 'superSyncOps' },
    );
    provider.getLastServerSeq.and.resolveTo(0);
    provider.setLastServerSeq.and.resolveTo();
  });

  for (const mode of ['immediate', 'deferred'] as const) {
    it(`persists the accepted weekly outcome and the ordinary plugin receipt (${mode})`, async () => {
      const { op, outcome } = prepareWeeklyOp();
      const control = pluginOp();
      const seq = await journal.append(op);
      await journal.append(control);
      let confirmedAt = Date.now();
      provider.uploadOps.and.callFake(async (ops, clientId) => {
        expect(clientId).toBe(CLIENT);
        expect(ops.map(({ id }) => id)).toEqual([op.id, control.id]);
        expect(ops.find(({ id }) => id === op.id)?.payload).toEqual(op.payload);
        expect((await journal.getOpById(op.id))?.syncedAt).toBeUndefined();
        confirmedAt = Date.now();
        return {
          results: [
            { opId: control.id, accepted: true, serverSeq: 2 },
            { opId: op.id, accepted: true, serverSeq: 1 },
          ],
          latestSeq: 2,
        };
      });

      const result =
        mode === 'immediate'
          ? await TestBed.inject(OperationLogUploadService).uploadPendingOps(provider, {
              fenceEpoch: 5,
            })
          : await TestBed.inject(OperationLogSyncService).uploadPendingOps(provider, {
              fenceEpoch: 5,
              skipServerMigrationCheck: true,
            });
      expect(result).toEqual(jasmine.objectContaining({ uploadedCount: 2 }));
      expect(assertSyncEpochUnchanged).toHaveBeenCalledWith(
        5,
        mode === 'immediate' ? 'upload acknowledgement' : 'deferred acknowledgement',
      );
      expect((await journal.getOpById(op.id))?.syncedAt).toEqual(jasmine.any(Number));
      const proof = await journal.readWeeklyExactUpload(op.id);
      expect(proof).toEqual({
        opId: op.id,
        clientId: CLIENT,
        seq,
        outcomeSha256: await fingerprintWeeklyActiveOutcome(outcome),
        confirmedAt: jasmine.any(Number),
      });
      expect(proof?.confirmedAt).toBeGreaterThanOrEqual(confirmedAt);
      expect(proof?.confirmedAt).toBeLessThanOrEqual(Date.now());

      expect((await journal.getOpById(control.id))?.syncedAt).toEqual(
        jasmine.any(Number),
      );
      expect(await journal.readWeeklyExactUpload(control.id)).toBeUndefined();
      const receipts = await TestBed.inject(ReceiptStore).read([PLUGIN_ENTITY]);
      expect(receipts.get(PLUGIN_ENTITY)).toEqual([
        jasmine.objectContaining({
          clientId: CLIENT,
          encodedSha256: await sha256(new TextEncoder().encode(PLUGIN_DATA)),
        }),
      ]);
    });
  }
});
