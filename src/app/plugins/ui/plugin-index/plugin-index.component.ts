import {
  ChangeDetectionStrategy,
  Component,
  effect,
  ElementRef,
  inject,
  Input,
  OnDestroy,
  OnInit,
  signal,
  ViewChild,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { Subscription } from 'rxjs';
import { trigger, transition, style, animate } from '@angular/animations';
import { ANI_ENTER_TIMING } from '../../../ui/animations/animation.const';
import { PAGE_ENTER_FROM } from '../../../ui/animations/warp-route';
import { PluginCleanupService } from '../../plugin-cleanup.service';
import { refreshPluginTheme } from '../../util/plugin-iframe.util';
import {
  MatCard,
  MatCardContent,
  MatCardHeader,
  MatCardTitle,
} from '@angular/material/card';
import { TranslateService, TranslatePipe } from '@ngx-translate/core';
import { T } from '../../../t.const';
import { PluginLog } from '../../../core/log';
import { LayoutService } from '../../../core-ui/layout/layout.service';
import { MatButton } from '@angular/material/button';
import { MatIcon } from '@angular/material/icon';
import { MatProgressSpinner } from '@angular/material/progress-spinner';
import { GlobalThemeService } from '../../../core/theme/global-theme.service';
import { createPluginIframeLoader } from '../../util/setup-plugin-iframe';
import { CustomThemeService } from '../../../core/theme/custom-theme.service';

@Component({
  selector: 'plugin-index',
  templateUrl: './plugin-index.component.html',
  styleUrls: ['./plugin-index.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  standalone: true,
  imports: [
    MatButton,
    MatIcon,
    MatProgressSpinner,
    MatCard,
    MatCardContent,
    MatCardHeader,
    MatCardTitle,
    TranslatePipe,
  ],
  animations: [
    // Another plugin in the reused page: the content swap of a page change
    // (`workViewProjectChangeAnimation` offset).
    trigger('pluginSwitch', [
      transition('* => *', [
        style({ opacity: 0, transform: PAGE_ENTER_FROM }),
        animate(ANI_ENTER_TIMING, style({ opacity: 1, transform: 'none' })),
      ]),
    ]),
  ],
})
export class PluginIndexComponent implements OnInit, OnDestroy {
  @ViewChild('iframe', { static: false }) iframeRef?: ElementRef<HTMLIFrameElement>;

  // Optional input for direct plugin ID (for embedding in other components)
  @Input() directPluginId?: string;
  // Optional input to hide the back button and header UI
  @Input() showFullUI: boolean = true;
  // Optional input to use side panel configuration instead of full page
  @Input() useSidePanelConfig: boolean = false;
  // Skip tearing down hook registrations / bridge state on destroy.
  // Set true when embedding the component repeatedly (e.g. work-view embed
  // toggled on/off), so the plugin keeps its registrations across mounts.
  @Input() skipCleanupOnDestroy: boolean = false;

  private readonly _load = createPluginIframeLoader();
  private readonly _route = inject(ActivatedRoute);
  private readonly _router = inject(Router);
  private readonly _sanitizer = inject(DomSanitizer);
  private readonly _cleanupService = inject(PluginCleanupService);
  private readonly _translateService = inject(TranslateService);
  private readonly _layoutService = inject(LayoutService);
  private readonly _globalThemeService = inject(GlobalThemeService);
  private readonly _customThemeService = inject(CustomThemeService);

  T = T;

  readonly pluginId = signal<string>('');
  readonly isLoading = signal<boolean>(true);
  readonly error = signal<string | null>(null);
  readonly iframeSrcdoc = signal<SafeHtml | null>(null);
  readonly isResizing = this._layoutService.isPanelResizing;

  // The iframe holds a copy of the theme tokens; re-copy them on a theme switch
  // so an open plugin view follows without reloading.
  // shortcut: tracks dark mode and custom themes — a project color change
  // while a plugin view is open still needs a reopen.
  private readonly _themeSync = effect(() => {
    this._globalThemeService.isDarkTheme();
    this._customThemeService.appliedThemeVersion();
    const iframe = this.iframeRef?.nativeElement;
    if (iframe) {
      refreshPluginTheme(iframe);
    }
  });

  private _closeIframe?: () => void;
  private _routeSubscription?: Subscription;
  private _loadId = 0;

  async ngOnInit(): Promise<void> {
    // If directPluginId is provided, load that plugin directly
    if (this.directPluginId) {
      this.pluginId.set(this.directPluginId);
      // NOTE: no _cleanupIframeCommunication() here. On a fresh mount there is
      // nothing to tear down, and the empty-document srcdoc it would set just
      // forces an extra iframe load + change-detection pass before the real
      // document — widening the load-timing race that blanked the panel (#8394).
      try {
        await this._loadPluginIndex(this.directPluginId);
      } catch (err) {
        if (this._loadId !== 0) return;
        PluginLog.err('Failed to load plugin index:', err);
        this.error.set(err instanceof Error ? err.message : 'Failed to load plugin');
        this.isLoading.set(false);
      }
      return;
    }

    // Subscribe to route parameter changes to handle navigation between plugins
    this._routeSubscription = this._route.paramMap.subscribe(async (params) => {
      const newPluginId = params.get('pluginId');
      PluginLog.log(
        'Route paramMap changed, newPluginId:',
        newPluginId,
        'currentPluginId:',
        this.pluginId(),
      );

      if (!newPluginId) {
        this._cleanupIframeCommunication();
        this.pluginId.set('');
        this.error.set('Plugin ID not provided');
        this.isLoading.set(false);
        return;
      }

      // Skip if it's the same plugin (prevent unnecessary reloads)
      if (this.pluginId() === newPluginId) {
        PluginLog.log('Same plugin ID, skipping reload');
        return;
      }

      PluginLog.log(
        `Navigating from plugin "${this.pluginId()}" to plugin "${newPluginId}"`,
      );

      // Clean up previous iframe communication BEFORE setting new plugin ID
      this._cleanupIframeCommunication();

      // Reset state when navigating to a different plugin
      this.isLoading.set(true);
      this.error.set(null);
      this.pluginId.set(newPluginId);

      const loadId = this._loadId;
      try {
        await this._loadPluginIndex(newPluginId);
      } catch (err) {
        if (loadId !== this._loadId) return;
        PluginLog.err('Failed to load plugin index:', err);
        this.error.set(err instanceof Error ? err.message : 'Failed to load plugin');
        this.isLoading.set(false);
      }
    });
  }

  ngOnDestroy(): void {
    this._cleanupIframeCommunication();
    if (this._routeSubscription) {
      this._routeSubscription.unsubscribe();
    }
  }

  goBack(): void {
    this._router.navigate(['/config'], { fragment: 'plugins' });
  }

  private async _loadPluginIndex(pluginId: string): Promise<void> {
    const id = this._loadId;
    const isActive = (): boolean => id === this._loadId && this.pluginId() === pluginId;
    const { html: iframeHtml, close } = (await this._load(pluginId, isActive)) ?? {};
    if (!isActive()) return close?.();
    if (!close || !iframeHtml) return;
    this._closeIframe?.();
    this._closeIframe = close;

    // Set the iframe document. `srcdoc` is a SecurityContext.HTML sink, so the
    // host-built document (which contains the inline API bridge <script>) must
    // be marked trusted or Angular's HTML sanitizer would strip the script.
    this.iframeSrcdoc.set(this._sanitizer.bypassSecurityTrustHtml(iframeHtml));
    this.isLoading.set(false);
    PluginLog.log(`Plugin ${pluginId} iframe srcdoc set, loading complete`);
  }

  private _cleanupIframeCommunication(): void {
    this._loadId++;
    const currentPluginId = this.pluginId();
    PluginLog.log(`Cleaning up iframe communication for plugin: ${currentPluginId}`);

    this._closeIframe?.();
    this._closeIframe = undefined;

    // Clear iframe reference from cleanup service (but don't remove from DOM).
    // Skip when embedding (work-view, side panel) so the plugin keeps its hook
    // and button registrations across embed mount/unmount cycles.
    if (currentPluginId && !this.skipCleanupOnDestroy) {
      this._cleanupService.cleanupPlugin(currentPluginId);
      PluginLog.log(`Cleaned up plugin references for: ${currentPluginId}`);
    }

    // Reset iframe to an empty document to stop execution but keep it in DOM
    this.iframeSrcdoc.set(
      this._sanitizer.bypassSecurityTrustHtml('<html><body></body></html>'),
    );
    PluginLog.log(`Reset iframe to empty document for plugin: ${currentPluginId}`);
  }

  onIframeLoad(): void {
    PluginLog.log('Plugin iframe loaded for plugin:', this.pluginId());

    if (this.iframeRef?.nativeElement && this.pluginId()) {
      this._cleanupService.registerIframe(this.pluginId(), this.iframeRef.nativeElement);
    }
    // A theme switch before load reached the initial about:blank document
    if (this.iframeRef?.nativeElement) {
      refreshPluginTheme(this.iframeRef.nativeElement);
    }
  }
}
