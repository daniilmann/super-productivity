import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { protocol, session, WebContentsView } from 'electron';
import type { BrowserWindow, Session, WebFrameMain, WebPreferences } from 'electron';
import { assertSecureWebPreferences } from '../web-preferences-guard';
import type { AssistantScope } from './consent-broker';
import { createAssistantDraftChannel, getAssistantDraftSession } from './draft-channel';
import type { AssistantDraftStore } from './draft-channel';
import type { KrDocumentExit, RequestKrDocument } from './kr-document';
import { hasOnlyFields } from './dialogue-response';
import type { KrEvidenceRequest } from './kr-evidence-protocol';
import {
  KR_EVIDENCE_REVISION,
  KR_READ_DOCUMENT_ARGUMENT,
} from './kr-projection-protocol';
import { isRecord, isUuid } from './kr-format';
import { ASSISTANT_PLUGIN_PAGE } from './plugin-assets';
import type { readAssistantPluginAssets } from './plugin-assets';

export const ASSISTANT_PLUGIN_SCHEME = 'planner-assistant';
export const registerAssistantPluginScheme = (): void => {
  protocol.registerSchemesAsPrivileged([
    { scheme: ASSISTANT_PLUGIN_SCHEME, privileges: { standard: true, secure: true } },
  ]);
};
const ORIGIN = `${ASSISTANT_PLUGIN_SCHEME}://sp-telos`;
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; " +
  "frame-ancestors 'none'; form-action 'none'";
const activeDraftSessions = new WeakSet<Session>();

interface AssistantPluginDocument {
  isLive: () => boolean;
  verify: () => Promise<boolean>;
  setEvidenceRevision(revision: string): void;
  getDraftStore: () => AssistantDraftStore | undefined;
  requestKr: RequestKrDocument;
  setKrHost(handler: (request: KrDocumentExit) => unknown): void;
  setKrEvidence(handler: (request: KrEvidenceRequest) => unknown): void;
  close: () => void;
}

export const createAssistantPluginDocument = (
  parent: BrowserWindow,
  assets: ReturnType<typeof readAssistantPluginAssets>,
  scope: Readonly<AssistantScope>,
  getScope: () => AssistantScope | undefined,
  revoke: () => void,
  throughGeneration?: number,
  readOnly = false,
): AssistantPluginDocument => {
  const page = `${ORIGIN}/${randomUUID()}/${ASSISTANT_PLUGIN_PAGE}`;
  const assetUrl = (name: string): string =>
    name === ASSISTANT_PLUGIN_PAGE ? page : `${ORIGIN}/${name}`;
  const routes = new Map(Array.from(assets, ([name, asset]) => [assetUrl(name), asset]));
  const localSession = readOnly
    ? session.fromPartition('planner-telos-kr-projection', { cache: false })
    : getAssistantDraftSession(scope.profileId);
  if (!getScope() || activeDraftSessions.has(localSession)) {
    throw new Error('Assistant document session is unavailable');
  }
  const webPreferences: WebPreferences = {
    session: localSession,
    preload: join(__dirname, 'plugin-preload.js'),
    ...(readOnly && { additionalArguments: [KR_READ_DOCUMENT_ARGUMENT] }),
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
  localSession.protocol.handle(ASSISTANT_PLUGIN_SCHEME, (request) => {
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
    localSession.protocol.unhandle(ASSISTANT_PLUGIN_SCHEME);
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
  let krHost: ((request: KrDocumentExit) => unknown) | undefined;
  let krEvidence: ((request: KrEvidenceRequest) => unknown) | undefined;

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
    krHost = undefined;
    krEvidence = undefined;
    if (!contents.isDestroyed()) {
      contents.ipc.removeHandler('assistant-plugin:kr-exit');
      contents.ipc.removeHandler('assistant-plugin:kr-evidence');
    }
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
  contents.ipc.handle(
    'assistant-plugin:kr-exit',
    (event, request: unknown, ...extra: unknown[]) => {
      if (
        !isLive() ||
        event.sender !== contents ||
        event.senderFrame !== frame ||
        extra.length ||
        readOnly ||
        !krHost ||
        !isRecord(request) ||
        !Array.isArray(request['args']) ||
        !isRecord(request['args'][0]) ||
        ![
          'readOwnerTurn',
          'readMeasurementSnapshot',
          'readJournal',
          'appendJournal',
        ].includes(String(request['operation']))
      ) {
        return undefined;
      }
      return krHost(request as unknown as KrDocumentExit);
    },
  );
  contents.ipc.handle(
    'assistant-plugin:kr-evidence',
    (event, request: unknown, ...extra: unknown[]) => {
      if (
        !isLive() ||
        event.sender !== contents ||
        event.senderFrame !== frame ||
        extra.length ||
        !krEvidence
      )
        return undefined;
      if (
        hasOnlyFields(request, ['operation']) &&
        (request.operation === 'read-registry' || request.operation === 'observe')
      )
        return krEvidence({ operation: request.operation });
      if (
        hasOnlyFields(request, ['operation', 'observationId']) &&
        request.operation === 'check-observation' &&
        isUuid(request.observationId)
      )
        return krEvidence({
          operation: 'check-observation',
          observationId: request.observationId,
        });
      return undefined;
    },
  );
  const channel = createAssistantDraftChannel(
    contents,
    scope,
    () => (isLive() && hasDraftAdapter ? frame : undefined),
    throughGeneration,
  );
  return {
    isLive,
    requestKr: (request) =>
      (request.operation === 'kr-read-history') === readOnly
        ? channel.requestKr(request)
        : Promise.resolve(undefined),
    setEvidenceRevision: (revision) => {
      if (isLive()) frame?.send(KR_EVIDENCE_REVISION, revision);
    },
    setKrHost: (handler) => {
      krHost = handler;
    },
    setKrEvidence: (handler) => {
      krEvidence = handler;
    },
    getDraftStore: () =>
      !readOnly && isLive() && hasDraftAdapter ? channel.store : undefined,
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
            finish(!readOnly || connected);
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
