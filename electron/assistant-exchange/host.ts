import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, powerMonitor, session } from 'electron';
import type { BrowserWindowConstructorOptions, WebFrameMain } from 'electron';
import { getIsLocked, getIsQuiting } from '../shared-state';
import { assertSecureWebPreferences } from '../web-preferences-guard';
import {
  assistantUnavailable,
  createAssistantConsentBroker,
  createAssistantDialogue,
  isSameAssistantScope,
} from './consent-broker';
import type {
  AssistantExchangePorts,
  AssistantScope,
  AssistantSurface,
} from './consent-broker';
import type { AssistantDialogueRuntime } from './assistant-dialogue';
import { createC1Drafts } from './c1-drafts';
import { createC1Commands } from './c1-ipc';
import {
  bindAssistantCredentialRead,
  createAssistantCredentialSetup,
} from './credential-setup';
import type { AssistantCredentialSetup } from './credential-setup';
import type { AssistantDraftStore } from './draft-channel';
import type { ReadAssistantSource } from './dialogue-provenance';
import type { AssistantMeasurementSnapshot } from './measurement-model';
import type { AssistantC1Api, AssistantC1Availability } from './surface-api';

export type AssistantRuntime = (AssistantExchangePorts | AssistantDialogueRuntime) & {
  credentialSetup?: AssistantCredentialSetup;
};

interface AssistantDialogueContext {
  krRef?: string;
  verifiedDocument?: {
    drafts?: AssistantDraftStore;
    runtime?: AssistantRuntime;
    getTrustBinding?: () => string | undefined;
    recover?: (krRef: string) => ReturnType<AssistantC1Api['recoverMeasurements']>;
    readSource?: ReadAssistantSource;
    transferRef?: (
      krRef: string,
      snapshot: AssistantMeasurementSnapshot,
    ) => string | undefined;
    revokeKr?: () => void;
  };
}

interface AssistantWindowLifetime {
  signal: AbortSignal;
  onClosed: () => void;
}

const getRuntimeReadSource = (
  runtime: AssistantRuntime | undefined,
): ReadAssistantSource | undefined =>
  runtime && 'readSource' in runtime ? runtime.readSource : undefined;

interface AssistantWindowDraft {
  parent: BrowserWindow;
  parentFrame: WebFrameMain;
  scope: AssistantScope;
  krRef?: string;
  text: string;
}

export interface AssistantExchange {
  open: (
    parent: BrowserWindow,
    getVerifiedScope: () => AssistantScope | undefined,
    context?: Readonly<AssistantDialogueContext>,
    lifetime?: Readonly<AssistantWindowLifetime>,
  ) => Promise<boolean>;
  revoke: () => void;
}

const PAGE = join(__dirname, 'index.html');
const PAGE_URL = pathToFileURL(PAGE).href;
const RESOURCE_URLS = new Set([
  PAGE_URL,
  pathToFileURL(join(__dirname, 'renderer.js')).href,
  pathToFileURL(join(__dirname, 'dialogue-view.js')).href,
  pathToFileURL(join(__dirname, 'surface-view.js')).href,
  pathToFileURL(join(__dirname, 'surface.css')).href,
]);

export const canOpenAssistant = (
  parent: BrowserWindow,
  scope?: AssistantScope,
): scope is AssistantScope =>
  !!scope?.profileId &&
  Number.isSafeInteger(scope.generation) &&
  scope.generation >= 0 &&
  app.isReady() &&
  !app.commandLine.hasSwitch('no-sandbox') &&
  !parent.isDestroyed() &&
  !getIsLocked() &&
  !getIsQuiting();

const createC1Window = (parent: BrowserWindow): BrowserWindow => {
  const localSession = session.fromPartition('assistant-exchange', { cache: false });
  localSession.setPermissionCheckHandler(() => false);
  localSession.setPermissionRequestHandler((_contents, _permission, respond) => {
    respond(false);
  });
  localSession.webRequest.onBeforeRequest(({ url }, respond) => {
    respond({ cancel: !RESOURCE_URLS.has(url) });
  });
  const webPreferences: BrowserWindowConstructorOptions['webPreferences'] = {
    session: localSession,
    preload: join(__dirname, 'preload.js'),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webSecurity: true,
    webviewTag: false,
    allowRunningInsecureContent: false,
    disableDialogs: true,
    devTools: false,
    spellcheck: false,
  };
  assertSecureWebPreferences(webPreferences, 'assistant-exchange');
  return new BrowserWindow({
    parent,
    title: 'Ассистент Planner',
    show: false,
    width: 660,
    height: 650,
    webPreferences,
  });
};

export const createAssistantExchange = (
  defaultRuntime?: AssistantRuntime,
): AssistantExchange => {
  let revokeCurrent: (() => void) | undefined;
  let lastDraft: AssistantWindowDraft | undefined;

  const open: AssistantExchange['open'] = async (
    parent,
    getVerifiedScope,
    context,
    lifetime,
  ) => {
    const verifiedDocument = context?.verifiedDocument;
    const getTrustBinding = verifiedDocument?.getTrustBinding;
    const runtime = bindAssistantCredentialRead(
      verifiedDocument?.runtime ?? defaultRuntime,
      getTrustBinding,
    );
    const verifiedScope = getVerifiedScope();
    if (!canOpenAssistant(parent, verifiedScope) || lifetime?.signal.aborted) {
      return false;
    }

    revokeCurrent?.();
    const scope = { ...verifiedScope };
    const window = createC1Window(parent);
    const contents = window.webContents;
    const parentContents = parent.webContents;
    const parentFrame = parentContents.mainFrame;
    const krRef = context?.krRef;
    if (
      lastDraft &&
      (verifiedDocument ||
        lastDraft.parent !== parent ||
        lastDraft.parentFrame !== parentFrame ||
        !isSameAssistantScope(lastDraft.scope, scope) ||
        lastDraft.krRef !== krRef)
    ) {
      lastDraft = undefined;
    }
    const documentSessionId = randomUUID();
    let frame: WebFrameMain | undefined;
    let starting = true;
    let revoked = false;

    const markRevoked = (): void => {
      revoked = true;
      frame = undefined;
      credentials.cancel();
      dialogue?.revoke();
    };

    const revoke = (): void => {
      markRevoked();
      if (!window.isDestroyed()) {
        window.destroy();
      }
    };
    revokeCurrent = revoke;

    const getLiveSurface = (): AssistantSurface | undefined => {
      const currentScope = getVerifiedScope();
      if (
        !currentScope ||
        !isSameAssistantScope(scope, currentScope) ||
        (getTrustBinding && !getTrustBinding())
      ) {
        markRevoked();
      }
      if (
        revoked ||
        lifetime?.signal.aborted ||
        getIsLocked() ||
        getIsQuiting() ||
        !frame ||
        contents.isDestroyed() ||
        frame.detached ||
        contents.mainFrame !== frame ||
        frame.url !== PAGE_URL
      ) {
        return undefined;
      }
      return { senderFrame: frame, documentSessionId, ...scope };
    };

    const getAvailableSurface = (): AssistantSurface | undefined =>
      credentials.pending() ? undefined : getLiveSurface();
    const dialogue =
      runtime && 'readSource' in runtime
        ? createAssistantDialogue({ ...runtime, getLiveSurface: getAvailableSurface })
        : undefined;
    const broker =
      runtime && !('readSource' in runtime)
        ? createAssistantConsentBroker({
            ...runtime,
            getLiveSurface: getAvailableSurface,
          })
        : undefined;
    const drafts = createC1Drafts({
      dialogue,
      readSource: verifiedDocument?.readSource ?? getRuntimeReadSource(runtime),
      transferRef: verifiedDocument?.transferRef,
      scope,
      krRef,
      store: verifiedDocument?.drafts,
      memory: verifiedDocument
        ? undefined
        : {
            restore: lastDraft?.text,
            save: (input) => {
              lastDraft = { parent, parentFrame, scope, ...input };
            },
            forget: () => {
              lastDraft = undefined;
            },
          },
      isLive: (sender) => getAvailableSurface()?.senderFrame === sender,
    });

    const credentials = createAssistantCredentialSetup({
      runtime,
      scope,
      getTrustBinding,
      isLive: () => !!getLiveSurface(),
      onBegin: () => {
        verifiedDocument?.revokeKr?.();
        broker?.revokeCurrentPreview();
        dialogue?.revoke();
      },
    });

    const getAvailability = async (): Promise<AssistantC1Availability> => ({
      ...((await (dialogue ?? broker)?.getAvailability()) ??
        assistantUnavailable('adapter-unavailable')),
      canSetCredential: credentials.available(),
    });

    const runCommand = createC1Commands({
      dialogue,
      broker,
      drafts,
      recoverMeasurements: async (sender, attemptId) => {
        const recover = verifiedDocument?.recover;
        if (!krRef || !drafts.hasKeyResult() || !recover) return [];
        const result = await recover(krRef).catch(() => undefined);
        if (getAvailableSurface()?.senderFrame !== sender || !drafts.hasKeyResult())
          return [];
        return !attemptId || result?.some((receipt) => receipt.attemptId === attemptId)
          ? result
          : undefined;
      },
      getAvailability,
      setCredential: credentials.set,
    });
    contents.ipc.handle(
      'assistant-exchange:c1',
      (event, command: unknown, value: unknown, ...extra: unknown[]) => {
        const sender = event.senderFrame;
        if (
          !sender ||
          event.sender !== contents ||
          sender !== getLiveSurface()?.senderFrame ||
          credentials.pending()
        ) {
          return undefined;
        }
        return runCommand(sender, command, value, extra.length === 0);
      },
    );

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
      if (!starting || !isMainFrame || isSameDocument || url !== PAGE_URL) {
        revoke();
      }
      starting = false;
    });
    contents.on('did-frame-navigate', (_event, url, _code, _status, isMainFrame) => {
      if (!revoked && !frame && isMainFrame && url === PAGE_URL) {
        frame = contents.mainFrame;
      } else {
        revoke();
      }
    });
    contents.on('did-navigate-in-page', revoke);
    contents.on('render-process-gone', revoke);

    const onParentNavigation = ({
      isMainFrame,
    }: Electron.WebContentsDidStartNavigationEventParams): void => {
      if (isMainFrame) {
        revoke();
      }
    };
    parentContents.on('did-start-navigation', onParentNavigation);
    parent.once('closed', revoke);
    powerMonitor.on('lock-screen', revoke);
    powerMonitor.on('suspend', revoke);
    lifetime?.signal.addEventListener('abort', revoke);
    window.once('close', markRevoked);
    window.once('closed', () => {
      markRevoked();
      if (revokeCurrent === revoke) {
        revokeCurrent = undefined;
      }
      if (!parentContents.isDestroyed()) {
        parentContents.off('did-start-navigation', onParentNavigation);
      }
      parent.off('closed', revoke);
      powerMonitor.off('lock-screen', revoke);
      powerMonitor.off('suspend', revoke);
      lifetime?.signal.removeEventListener('abort', revoke);
      lifetime?.onClosed();
    });

    try {
      await window.loadFile(PAGE);
      if (getLiveSurface()) {
        window.show();
        return true;
      }
    } catch {
      revoke();
      return false;
    }
    revoke();
    return false;
  };

  return {
    open,
    revoke: () => {
      revokeCurrent?.();
    },
  };
};

export const assistantExchange = createAssistantExchange();
