import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { TranslateStore } from '@ngx-translate/core';
import { NEVER } from 'rxjs';
import { DataInitService } from '../core/data-init/data-init.service';
import { GlobalTrackingIntervalService } from '../core/global-tracking-interval/global-tracking-interval.service';
import { NotifyService } from '../core/notify/notify.service';
import { GlobalThemeService } from '../core/theme/global-theme.service';
import { ClientIdService } from '../core/util/client-id.service';
import { PanelTaskChangesService } from '../features/boards/board-panel/panel-task-changes.service';
import { TimeBlockDeleteSidecarService } from '../features/calendar-integration/time-block/time-block-delete-sidecar.service';
import { DeletedTaskIssueSidecarService } from '../features/issue/two-way-sync/deleted-task-issue-sidecar.service';
import { IssueSyncAdapterRegistryService } from '../features/issue/two-way-sync/issue-sync-adapter-registry.service';
import { IssueSyncStateService } from '../features/issue/two-way-sync/issue-sync-state.service';
import { ProjectService } from '../features/project/project.service';
import { TagService } from '../features/tag/tag.service';
import { TaskBulkActionService } from '../features/tasks/task-bulk-action.service';
import { TaskFocusService } from '../features/tasks/task-focus.service';
import { TaskMoveToProjectService } from '../features/tasks/task-move-to-project.service';
import { TaskMultiSelectService } from '../features/tasks/task-multi-select.service';
import { TaskService } from '../features/tasks/task.service';
import { WEEKLY_TASK_WRITE_ENABLED } from '../features/tasks/weekly-planning/weekly-task-write-gate';
import { WorkContextService } from '../features/work-context/work-context.service';
import { SyncWrapperService } from '../imex/sync/sync-wrapper.service';
import { LocaleDatePipe } from '../ui/pipes/locale-date.pipe';
import { PluginHttpService } from './issue-provider/plugin-http.service';
import { PluginIssueProviderRegistryService } from './issue-provider/plugin-issue-provider-registry.service';
import { PluginOAuthBridgeService } from './oauth/plugin-oauth-bridge.service';
import { PluginBridgeContextService } from './plugin-bridge-context.service';
import { PluginBridgeService } from './plugin-bridge.service';
import { PluginConfigService } from './plugin-config.service';
import { PluginHooksService } from './plugin-hooks';
import { PluginI18nService } from './plugin-i18n.service';
import { PluginTaskContextMenuRegistryService } from './plugin-task-context-menu-registry.service';
import { PluginUserPersistenceService } from './plugin-user-persistence.service';
import { PluginSecretService } from './secret/plugin-secret.service';

export const createPriorityWriteScope = (
  taskId: string,
  enabled: boolean,
  clientIds: Pick<
    ClientIdService,
    'loadCommittedClientId' | 'getOrGenerateClientId'
  > = TestBed.inject(ClientIdService),
): EnvironmentInjector =>
  createEnvironmentInjector(
    [
      TaskService,
      PanelTaskChangesService,
      TaskBulkActionService,
      IssueSyncStateService,
      PluginBridgeService,
      PluginI18nService,
      { provide: ClientIdService, useValue: clientIds },
      { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: enabled },
      { provide: WorkContextService, useValue: { activeWorkContext$: NEVER } },
      { provide: GlobalTrackingIntervalService, useValue: { tick$: NEVER } },
      {
        provide: TaskMultiSelectService,
        useValue: {
          selectedIdsInDomOrder: () => [taskId],
          setBulkFeedbackSuppressed: () => undefined,
          isTouchSelectionMode: () => true,
          clear: () => undefined,
        },
      },
      { provide: TranslateStore, useValue: { getTranslations: () => ({}) } },
      PluginBridgeContextService,
      // These ports do not participate in an update of notes and priority.
      ...[
        Router,
        DataInitService,
        TaskFocusService,
        TimeBlockDeleteSidecarService,
        DeletedTaskIssueSidecarService,
        TaskMoveToProjectService,
        ProjectService,
        TagService,
        LocaleDatePipe,
        NotifyService,
        PluginHooksService,
        PluginUserPersistenceService,
        PluginConfigService,
        SyncWrapperService,
        PluginIssueProviderRegistryService,
        GlobalThemeService,
        IssueSyncAdapterRegistryService,
        PluginHttpService,
        PluginOAuthBridgeService,
        PluginSecretService,
        PluginTaskContextMenuRegistryService,
      ].map((provide) => ({ provide, useValue: {} })),
    ],
    TestBed.inject(EnvironmentInjector),
  );
