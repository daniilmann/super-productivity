import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { app, BrowserWindow, powerMonitor, protocol, session } from 'electron';
import type {
  IpcMainInvokeEvent,
  WebContents,
  WebFrameMain,
  WebPreferences,
} from 'electron';
import { getIsLocked, getIsQuiting } from '../shared-state';
import { assertSecureWebPreferences } from '../web-preferences-guard';
import { isSameAssistantScope } from './consent-broker';
import type { AssistantScope } from './consent-broker';
import type { AssistantExchange } from './host';
import { ASSISTANT_PLUGIN_PAGE, readAssistantPluginAssets } from './plugin-assets';

const SCHEME = 'planner-assistant';
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; " +
  "frame-ancestors 'none'; form-action 'none'";
const installedEntries = new WeakSet<WebContents>();

export const registerAssistantPluginScheme = (): void => {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true } },
  ]);
};

export interface AssistantProfilePort {
  getActiveScope: () => Readonly<AssistantScope> | undefined;
  // Notify synchronously on every change (including removal or reactivation).
  onScopeChanged: (invalidate: () => void) => () => void;
}

export interface AssistantPluginPorts {
  profile: AssistantProfilePort;
  readArchive: () => Promise<Uint8Array>;
  verifyArchive: (candidate: unknown) => Buffer | undefined;
  exchange: AssistantExchange;
}

interface AssistantPluginDocument {
  contents: WebContents;
  isLive: () => boolean;
  ownsSender: (event: IpcMainInvokeEvent) => boolean;
  load: () => Promise<void>;
  show: () => void;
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
  contents.ipc.handle('assistant-plugin:request-open', (event) => {
    if (
      !open ||
      event.sender !== contents ||
      !event.senderFrame ||
      event.senderFrame !== contents.mainFrame
    ) {
      return false;
    }
    return open();
  });
  installedEntries.add(contents);
};

const createAssistantPluginLoader = (
  parent: BrowserWindow,
  { profile, readArchive, verifyArchive, exchange }: AssistantPluginPorts,
): (() => Promise<boolean>) => {
  const parentContents = parent.webContents;
  let active: Promise<boolean> | undefined;

  const open = async (forget: () => void): Promise<boolean> => {
    const currentScope = profile.getActiveScope();
    if (
      !currentScope?.profileId ||
      !Number.isSafeInteger(currentScope.generation) ||
      !app.isReady() ||
      app.commandLine.hasSwitch('no-sandbox') ||
      parent.isDestroyed() ||
      getIsLocked() ||
      getIsQuiting()
    ) {
      forget();
      return false;
    }

    const scope = { ...currentScope };
    let revoked = false;
    let closeDocument: (() => void) | undefined;
    let openedConsent = false;
    let unsubscribe: (() => void) | undefined;

    const getScope = (): AssistantScope | undefined => {
      const latest = profile.getActiveScope();
      if (revoked || getIsLocked() || getIsQuiting() || !latest) {
        return undefined;
      }
      return isSameAssistantScope(scope, latest) ? { ...scope } : undefined;
    };
    const revoke = (): void => {
      if (revoked) {
        return;
      }
      revoked = true;
      if (openedConsent) {
        exchange.revoke();
      }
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
      const document = createAssistantPluginDocument(parent, assets, revoke);
      closeDocument = document.close;
      const getLiveScope = (): AssistantScope | undefined =>
        document.isLive() ? getScope() : undefined;
      let openingConsent = false;
      document.contents.ipc.handle('assistant-plugin:open-consent', async (event) => {
        if (!document.ownsSender(event) || !getLiveScope() || openingConsent) {
          return false;
        }
        openingConsent = true;
        openedConsent = true;
        try {
          return await exchange.open(parent, getLiveScope);
        } catch {
          revoke();
          return false;
        } finally {
          openingConsent = false;
        }
      });

      await document.load();
      if (getLiveScope()) {
        document.show();
        return true;
      }
    } catch {
      revoke();
      return false;
    }
    revoke();
    return false;
  };

  return (): Promise<boolean> => {
    if (!active) {
      const forget = (): void => {
        if (active === attempt) {
          active = undefined;
        }
      };
      const attempt: Promise<boolean> = Promise.resolve()
        .then(() => open(forget))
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
  revoke: () => void,
): AssistantPluginDocument => {
  const origin = `${SCHEME}://${randomUUID()}`;
  const page = `${origin}/${ASSISTANT_PLUGIN_PAGE}`;
  const routes = new Map(
    Array.from(assets, ([name, asset]) => [`${origin}/${name}`, asset]),
  );
  const localSession = session.fromPartition(
    `planner-assistant-plugin-${String(parent.id)}`,
    { cache: false },
  );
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
  localSession.webRequest.onBeforeRequest(({ url, resourceType }, respond) => {
    const allowed = resourceType === 'mainFrame' ? url === page : routes.has(url);
    respond({ cancel: !allowed });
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
  const removeRoutes = (): void => {
    routes.clear();
    localSession.protocol.unhandle(SCHEME);
  };

  let window: BrowserWindow;
  try {
    window = new BrowserWindow({
      parent,
      title: 'Ассистент Planner',
      show: false,
      webPreferences,
    });
  } catch (error) {
    removeRoutes();
    throw error;
  }

  const contents = window.webContents;
  let frame: WebFrameMain | undefined;
  let started = false;
  let loaded = false;
  let closed = false;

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
    removeRoutes();
    if (!window.isDestroyed()) {
      window.destroy();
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
  window.on('close', revoke);
  window.once('closed', revoke);

  const isLive = (): boolean =>
    !!frame &&
    loaded &&
    !closed &&
    !contents.isDestroyed() &&
    contents.session === localSession &&
    !frame.detached &&
    contents.mainFrame === frame &&
    frame.url === page;

  return {
    contents,
    isLive,
    ownsSender: (event): boolean =>
      isLive() && event.sender === contents && event.senderFrame === frame,
    load: async () => {
      await contents.loadURL(page);
      loaded = true;
    },
    show: () => {
      window.show();
    },
    close,
  };
};
