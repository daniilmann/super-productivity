import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { app, powerMonitor, protocol, WebContentsView } from 'electron';
import type {
  BrowserWindow,
  Session,
  WebContents,
  WebFrameMain,
  WebPreferences,
} from 'electron';
import { getIsLocked, getIsQuiting } from '../shared-state';
import { assertSecureWebPreferences } from '../web-preferences-guard';
import { isSameAssistantScope } from './consent-broker';
import type { AssistantScope } from './consent-broker';
import { createAssistantDraftChannel, getAssistantDraftSession } from './draft-channel';
import type { AssistantDraftStore } from './draft-channel';
import { canOpenAssistant } from './host';
import type { AssistantExchange } from './host';
import { ASSISTANT_PLUGIN_PAGE, readAssistantPluginAssets } from './plugin-assets';

const SCHEME = 'planner-assistant';
const ORIGIN = `${SCHEME}://sp-telos`;
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; " +
  "frame-ancestors 'none'; form-action 'none'";
const installedEntries = new WeakSet<WebContents>();
const activeDraftSessions = new WeakSet<Session>();

export const registerAssistantPluginScheme = (): void => {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true } },
  ]);
};

export interface AssistantProfilePort {
  getActiveScope: () => Readonly<AssistantScope> | undefined;
  // Notify synchronously on every change (including removal or reactivation).
  onScopeChanged: (invalidate: () => void) => () => void;
  // The trusted profile supplies its durable, owner-confirmed wipe boundary.
  getDraftWipeThroughGeneration?: (scope: Readonly<AssistantScope>) => number | undefined;
}

export interface AssistantPluginPorts {
  profile: AssistantProfilePort;
  readArchive: () => Promise<Uint8Array>;
  verifyArchive: (candidate: unknown) => Buffer | undefined;
  exchange: AssistantExchange;
}

interface AssistantPluginDocument {
  isLive: () => boolean;
  verify: () => Promise<boolean>;
  getDraftStore: () => AssistantDraftStore | undefined;
  close: () => void;
}

export const installAssistantPluginEntry = (
  parent: BrowserWindow,
  ports?: AssistantPluginPorts,
): void => {
  const contents = parent.webContents;
  if (installedEntries.has(contents)) {
    return;
  }
  const open = ports && createAssistantPluginLoader(parent, ports);
  contents.ipc.handle(
    'assistant-plugin:request-open',
    (event, krRef: unknown, ...extra: unknown[]) => {
      if (
        !open ||
        event.sender !== contents ||
        !event.senderFrame ||
        event.senderFrame !== contents.mainFrame ||
        extra.length > 0
      ) {
        return false;
      }
      if (krRef === undefined) {
        return open();
      }
      return typeof krRef === 'string' && krRef.length <= 256 && krRef.trim()
        ? open(krRef)
        : false;
    },
  );
  installedEntries.add(contents);
};

const createAssistantPluginLoader = (
  parent: BrowserWindow,
  { profile, readArchive, verifyArchive, exchange }: AssistantPluginPorts,
): ((krRef?: string) => Promise<boolean>) => {
  const parentContents = parent.webContents;
  let active: Promise<boolean> | undefined;

  const open = async (
    krRef: string | undefined,
    forget: () => void,
  ): Promise<boolean> => {
    const currentScope = profile.getActiveScope();
    if (!canOpenAssistant(parent, currentScope)) {
      forget();
      return false;
    }

    const scope = { ...currentScope };
    const lifetime = new AbortController();
    let closeDocument: (() => void) | undefined;
    let unsubscribe: (() => void) | undefined;

    const getScope = (): AssistantScope | undefined => {
      if (lifetime.signal.aborted || getIsLocked() || getIsQuiting()) {
        return undefined;
      }
      const latest = profile.getActiveScope();
      return latest && isSameAssistantScope(scope, latest) ? { ...scope } : undefined;
    };
    const revoke = (): void => {
      if (lifetime.signal.aborted) {
        return;
      }
      lifetime.abort();
      closeDocument?.();
      unsubscribe?.();
      if (!parentContents.isDestroyed()) {
        parentContents.off('did-start-navigation', onParentNavigation);
      }
      parent.off('closed', revoke);
      app.off('before-quit', revoke);
      powerMonitor.off('lock-screen', revoke);
      powerMonitor.off('suspend', revoke);
      forget();
    };
    const onParentNavigation = ({
      isMainFrame,
    }: Electron.WebContentsDidStartNavigationEventParams): void => {
      if (isMainFrame) {
        revoke();
      }
    };
    try {
      const stopObserving = profile.onScopeChanged(revoke);
      if (!getScope()) {
        stopObserving();
        revoke();
        return false;
      }
      unsubscribe = stopObserving;
      parentContents.on('did-start-navigation', onParentNavigation);
      parent.once('closed', revoke);
      app.on('before-quit', revoke);
      powerMonitor.on('lock-screen', revoke);
      powerMonitor.on('suspend', revoke);
      const zip = verifyArchive(await readArchive());
      if (!zip || !getScope()) {
        revoke();
        return false;
      }
      const assets = readAssistantPluginAssets(zip);
      const throughGeneration = profile.getDraftWipeThroughGeneration?.({ ...scope });
      const document = createAssistantPluginDocument(
        parent,
        assets,
        scope,
        getScope,
        revoke,
        throughGeneration,
      );
      closeDocument = document.close;
      const getLiveScope = (): AssistantScope | undefined =>
        document.isLive() ? getScope() : undefined;
      if (await document.verify()) {
        const opened = await exchange.open(
          parent,
          getLiveScope,
          { krRef, verifiedDocument: { drafts: document.getDraftStore() } },
          {
            signal: lifetime.signal,
            onClosed: revoke,
          },
        );
        if (opened && getLiveScope()) {
          return true;
        }
      }
    } catch {
      revoke();
      return false;
    }
    revoke();
    return false;
  };

  return (krRef): Promise<boolean> => {
    if (!active) {
      const forget = (): void => {
        if (active === attempt) {
          active = undefined;
        }
      };
      const attempt: Promise<boolean> = Promise.resolve()
        .then(() => open(krRef, forget))
        .catch(() => {
          forget();
          return false;
        });
      active = attempt;
    }
    return active;
  };
};

const createAssistantPluginDocument = (
  parent: BrowserWindow,
  assets: ReturnType<typeof readAssistantPluginAssets>,
  scope: Readonly<AssistantScope>,
  getScope: () => AssistantScope | undefined,
  revoke: () => void,
  throughGeneration?: number,
): AssistantPluginDocument => {
  const page = `${ORIGIN}/${randomUUID()}/${ASSISTANT_PLUGIN_PAGE}`;
  const assetUrl = (name: string): string =>
    name === ASSISTANT_PLUGIN_PAGE ? page : `${ORIGIN}/${name}`;
  const routes = new Map(Array.from(assets, ([name, asset]) => [assetUrl(name), asset]));
  const localSession = getAssistantDraftSession(scope.profileId);
  if (!getScope() || activeDraftSessions.has(localSession)) {
    throw new Error('Assistant document session is unavailable');
  }
  const webPreferences: WebPreferences = {
    session: localSession,
    preload: join(__dirname, 'plugin-preload.js'),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webSecurity: true,
    webviewTag: false,
    disableDialogs: true,
    devTools: false,
    spellcheck: false,
  };
  assertSecureWebPreferences(webPreferences, 'assistant-plugin');
  localSession.setPermissionCheckHandler(() => false);
  localSession.setPermissionRequestHandler((_contents, _permission, respond) => {
    respond(false);
  });
  localSession.protocol.handle(SCHEME, (request) => {
    const asset = routes.get(request.url);
    if (!asset || request.method !== 'GET') {
      return new Response(null, { status: 404 });
    }
    return new Response(asset.bytes, {
      headers: [
        ['Content-Type', asset.contentType],
        ['Content-Security-Policy', CSP],
        ['Cache-Control', 'no-store'],
        ['X-Content-Type-Options', 'nosniff'],
      ],
    });
  });
  activeDraftSessions.add(localSession);
  const removeRoutes = (): void => {
    routes.clear();
    localSession.webRequest.onBeforeRequest((_details, respond) => {
      respond({ cancel: true });
    });
    localSession.protocol.unhandle(SCHEME);
    activeDraftSessions.delete(localSession);
  };

  let view: WebContentsView;
  try {
    view = new WebContentsView({ webPreferences });
    // Keep the verified document hidden for the lifetime of the user-facing C1.
    view.setVisible(false);
    parent.contentView.addChildView(view);
  } catch (error) {
    removeRoutes();
    throw error;
  }

  const contents = view.webContents;
  const contentsId = contents.id;
  localSession.webRequest.onBeforeRequest(
    ({ url, resourceType, webContentsId }, respond) => {
      const allowed = resourceType === 'mainFrame' ? url === page : routes.has(url);
      respond({
        cancel: !allowed || (webContentsId !== undefined && webContentsId !== contentsId),
      });
    },
  );
  let frame: WebFrameMain | undefined;
  let started = false;
  let verified = false;
  let hasDraftAdapter = false;
  let closed = false;
  let finishVerification: ((accepted: boolean) => void) | undefined;

  const blockDownload = (event: Electron.Event): void => {
    event.preventDefault();
  };
  localSession.on('will-download', blockDownload);

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    frame = undefined;
    finishVerification?.(false);
    channel.close();
    removeRoutes();
    if (!parent.isDestroyed()) {
      parent.contentView.removeChildView(view);
    }
    if (!contents.isDestroyed()) {
      view.webContents.close({ waitForBeforeUnload: false });
    }
    localSession.off('will-download', blockDownload);
  };
  const blockNavigation = (event: Electron.Event): void => {
    event.preventDefault();
    revoke();
  };
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
  contents.on('will-frame-navigate', blockNavigation);
  contents.on('will-redirect', blockNavigation);
  contents.on('did-start-navigation', ({ url, isMainFrame, isSameDocument }) => {
    if (started || !isMainFrame || isSameDocument || url !== page) {
      revoke();
    }
    started = true;
  });
  contents.on('did-frame-navigate', (_event, url, _code, _status, isMainFrame) => {
    if (!closed && started && !frame && isMainFrame && url === page) {
      frame = contents.mainFrame;
    } else {
      revoke();
    }
  });
  contents.on('did-navigate-in-page', revoke);
  contents.on('render-process-gone', revoke);
  contents.once('destroyed', revoke);

  const hasLiveFrame = (): boolean =>
    !!frame &&
    !closed &&
    !!getScope() &&
    !contents.isDestroyed() &&
    contents.session === localSession &&
    !frame.detached &&
    contents.mainFrame === frame &&
    frame.url === page;

  const isLive = (): boolean => verified && hasLiveFrame();
  const channel = createAssistantDraftChannel(
    contents,
    scope,
    () => (isLive() && hasDraftAdapter ? frame : undefined),
    throughGeneration,
  );
  return {
    isLive,
    getDraftStore: () => (isLive() && hasDraftAdapter ? channel.store : undefined),
    verify: () =>
      new Promise<boolean>((resolve) => {
        let target: WebFrameMain | undefined;
        const onReady = (
          event: Electron.IpcMainEvent,
          connected: unknown,
          ...extra: unknown[]
        ): void => {
          if (
            target &&
            event.sender === contents &&
            event.senderFrame === target &&
            hasLiveFrame() &&
            typeof connected === 'boolean' &&
            extra.length === 0
          ) {
            hasDraftAdapter = connected;
            finish(true);
          }
        };
        const finish = (accepted: boolean): void => {
          if (finishVerification !== finish) {
            return;
          }
          clearTimeout(timeout);
          contents.ipc.off('assistant-plugin:document-ready', onReady);
          finishVerification = undefined;
          verified = accepted;
          resolve(accepted);
        };
        const timeout = setTimeout(() => {
          finish(false);
        }, 5_000);
        finishVerification = finish;
        contents.ipc.on('assistant-plugin:document-ready', onReady);
        void contents
          .loadURL(page)
          .then(() => {
            if (finishVerification !== finish || !frame || !hasLiveFrame()) {
              finish(false);
              return;
            }
            target = frame;
            target.send('assistant-plugin:verify-document');
          })
          .catch(() => {
            finish(false);
          });
      }),
    close,
  };
};
