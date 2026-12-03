import { type Provider, signal } from '@angular/core';
import { of } from 'rxjs';
import { MatDialog } from '@angular/material/dialog';
import { TranslateService } from '@ngx-translate/core';
import { LegacyPfDbService } from '../../core/persistence/legacy-pf-db.service';
import { SnackService } from '../../core/snack/snack.service';
import { ReminderService } from '../../features/reminder/reminder.service';
import { TaskTimeSyncService } from '../../features/tasks/task-time-sync.service';
import { RemoteTrackingAndroidNotifierService } from '../../features/tracking-presence/remote-tracking-android-notifier.service';
import { TrackingPresenceService } from '../../features/tracking-presence/tracking-presence.service';
import { SuperSyncStatusService } from '../../op-log/sync/super-sync-status.service';
import { SuperSyncWebSocketService } from '../../op-log/sync/super-sync-websocket.service';
import { WsTriggeredDownloadService } from '../../op-log/sync/ws-triggered-download.service';
import { ImexViewService } from '../imex-meta/imex-view.service';
import { SyncIncompatibleVersionNoticeService } from './sync-incompatible-version-notice.service';
import { SyncUploadRejectionNoticeService } from './sync-upload-rejection-notice.service';
import { UserInputWaitStateService } from './user-input-wait-state.service';

export const ordinaryExchangeLeafProviders = (): Provider[] => [
  {
    provide: LegacyPfDbService,
    useValue: jasmine.createSpyObj<LegacyPfDbService>('legacy store', [
      'loadMetaModel',
      'saveMetaModel',
    ]),
  },
  { provide: SnackService, useValue: { open: jasmine.createSpy('open') } },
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
    useValue: { isConnected: signal(false), disconnect: () => undefined },
  },
  { provide: WsTriggeredDownloadService, useValue: { stop: () => undefined } },
  { provide: TrackingPresenceService, useValue: { stop: () => Promise.resolve() } },
  {
    provide: RemoteTrackingAndroidNotifierService,
    useValue: { stop: () => undefined },
  },
  {
    provide: ImexViewService,
    useValue: { setDataImportInProgress: () => undefined },
  },
  { provide: TaskTimeSyncService, useValue: { clear: () => undefined } },
];
