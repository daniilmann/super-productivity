import { BreakpointObserver, MediaMatcher } from '@angular/cdk/layout';
import { OverlayContainer } from '@angular/cdk/overlay';
import { Platform } from '@angular/cdk/platform';
import { _CdkPrivateStyleLoader } from '@angular/cdk/private';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import {
  createEnvironmentInjector,
  EnvironmentInjector,
  importProvidersFrom,
  type Provider,
} from '@angular/core';
import { MatIconRegistry } from '@angular/material/icon';
import { DomSanitizer, ɵDomSanitizerImpl } from '@angular/platform-browser';
import { Router } from '@angular/router';
import { ReducerManager } from '@ngrx/store';
import { MaterialCssVarsModule, MaterialCssVarsService } from 'angular-material-css-vars';
import { EMPTY, firstValueFrom } from 'rxjs';
import { LayoutService } from '../core-ui/layout/layout.service';
import {
  LAYOUT_FEATURE_NAME,
  layoutReducer,
} from '../core-ui/layout/store/layout.reducer';
import { ChromeExtensionInterfaceService } from '../core/chrome-extension-interface/chrome-extension-interface.service';
import { DataInitStateService } from '../core/data-init/data-init-state.service';
import { DataInitService } from '../core/data-init/data-init.service';
import { GlobalTrackingIntervalService } from '../core/global-tracking-interval/global-tracking-interval.service';
import { InputIntentService } from '../core/input-intent/input-intent.service';
import { NotifyService } from '../core/notify/notify.service';
import { CapacitorNotificationService } from '../core/platform/capacitor-notification.service';
import { CapacitorPlatformService } from '../core/platform/capacitor-platform.service';
import { CustomThemeService } from '../core/theme/custom-theme.service';
import { GlobalThemeService } from '../core/theme/global-theme.service';
import { IosKeyboardService } from '../core/theme/ios-keyboard.service';
import { ThemeStorageService } from '../core/theme/theme-storage.service';
import { TimeBlockDeleteSidecarService } from '../features/calendar-integration/time-block/time-block-delete-sidecar.service';
import { DeletedTagTitlesSidecarService } from '../features/issue/two-way-sync/deleted-tag-titles-sidecar.service';
import { DeletedTaskIssueSidecarService } from '../features/issue/two-way-sync/deleted-task-issue-sidecar.service';
import { IssueSyncAdapterRegistryService } from '../features/issue/two-way-sync/issue-sync-adapter-registry.service';
import { MenuTreeService } from '../features/menu-tree/menu-tree.service';
import { ProjectService } from '../features/project/project.service';
import { TagService } from '../features/tag/tag.service';
import { TaskFocusService } from '../features/tasks/task-focus.service';
import { TaskService } from '../features/tasks/task.service';
import { WEEKLY_TASK_WRITE_ENABLED } from '../features/tasks/weekly-planning/weekly-task-write-gate';
import { TimeTrackingService } from '../features/time-tracking/time-tracking.service';
import { UiHelperService } from '../features/ui-helper/ui-helper.service';
import { WorkContextService } from '../features/work-context/work-context.service';
import { SyncWrapperService } from '../imex/sync/sync-wrapper.service';
import { PluginHttpService } from './issue-provider/plugin-http.service';
import { PluginIssueProviderRegistryService } from './issue-provider/plugin-issue-provider-registry.service';
import { PluginOAuthBridgeService } from './oauth/plugin-oauth-bridge.service';
import { PluginOAuthService } from './oauth/plugin-oauth.service';
import { PluginAPI } from './plugin-api';
import { PluginBridgeContextService } from './plugin-bridge-context.service';
import { PluginBridgeService } from './plugin-bridge.service';
import { PluginCacheService } from './plugin-cache.service';
import { PluginConfigService } from './plugin-config.service';
import { PluginHooksService } from './plugin-hooks';
import { PluginI18nService } from './plugin-i18n.service';
import { PluginTaskContextMenuRegistryService } from './plugin-task-context-menu-registry.service';
import { PluginUserPersistenceService } from './plugin-user-persistence.service';

export const createWeeklyTaskPluginTestInjector = (
  parent: EnvironmentInjector,
  weeklyTaskWriteEnabled: boolean,
  providers: Provider[] = [],
): EnvironmentInjector =>
  createEnvironmentInjector(
    [
      { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: weeklyTaskWriteEnabled },
      {
        provide: Router,
        useValue: {
          events: EMPTY,
          url: '/',
          navigate: (): never => {
            throw new Error('Public batch tests do not navigate');
          },
        } satisfies Pick<Router, 'events' | 'url' | 'navigate'>,
      },
      provideHttpClient(),
      provideHttpClientTesting(),
      importProvidersFrom(MaterialCssVarsModule.forRoot({})),
      BreakpointObserver,
      { provide: DomSanitizer, useClass: ɵDomSanitizerImpl },
      MatIconRegistry,
      MaterialCssVarsService,
      MediaMatcher,
      OverlayContainer,
      Platform,
      _CdkPrivateStyleLoader,
      {
        provide: SyncWrapperService,
        useValue: {
          sync: (): never => {
            throw new Error('Public batch tests do not initiate network sync');
          },
        },
      },
      // Keep bridge-only service state outside the fuzz harness' device-swapped
      // injector. The store, capture, log and applier still come from the parent.
      CapacitorNotificationService,
      CapacitorPlatformService,
      ChromeExtensionInterfaceService,
      CustomThemeService,
      DataInitService,
      DataInitStateService,
      DeletedTagTitlesSidecarService,
      DeletedTaskIssueSidecarService,
      GlobalThemeService,
      GlobalTrackingIntervalService,
      InputIntentService,
      IosKeyboardService,
      IssueSyncAdapterRegistryService,
      LayoutService,
      MenuTreeService,
      NotifyService,
      PluginBridgeContextService,
      PluginBridgeService,
      PluginCacheService,
      PluginConfigService,
      PluginHooksService,
      PluginHttpService,
      PluginI18nService,
      PluginIssueProviderRegistryService,
      PluginOAuthBridgeService,
      PluginOAuthService,
      PluginTaskContextMenuRegistryService,
      PluginUserPersistenceService,
      ProjectService,
      TagService,
      TaskFocusService,
      TaskService,
      ThemeStorageService,
      TimeBlockDeleteSidecarService,
      TimeTrackingService,
      UiHelperService,
      WorkContextService,
      ...providers,
    ],
    parent,
  );

export const openWeeklyTaskPluginTestApi = async (
  injector: EnvironmentInjector,
): Promise<PluginAPI> => {
  injector.get(ReducerManager).addReducer(LAYOUT_FEATURE_NAME, layoutReducer);
  const bridge = injector.get(PluginBridgeService);
  await firstValueFrom(injector.get(DataInitStateService).isAllDataLoadedInitially$);
  return new PluginAPI(
    { theme: 'light', appVersion: '0.0.0', platform: 'web', isDev: false },
    'synthetic-plugin',
    bridge,
    injector.get(PluginI18nService),
  );
};
