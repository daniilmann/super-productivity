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
import { bindC1Journal, createC1Commands, createC1ProfileCommands } from './c1-ipc';
import {
  bindAssistantCredentialRead,
  createAssistantCredentialSetup,
} from './credential-setup';
import type { AssistantCredentialSetup } from './credential-setup';
import type { AssistantDraftStore } from './draft-channel';
import type { ReadAssistantSource } from './dialogue-provenance';
import type { KrProfileSetup } from './kr-profile-setup';
import type { OpenKrJournal } from './kr-projection-watch';
import type { AssistantMeasurementSnapshot } from './measurement-model';
import type { AssistantC1Api, AssistantC1Availability } from './surface-api';

export type AssistantRuntime = (AssistantExchangePorts | AssistantDialogueRuntime) & {
  credentialSetup?: AssistantCredentialSetup;
};

interface AssistantDialogueContext {
  krRef?: string;
  profileSetup?: KrProfileSetup;
  verifiedDocument?: {
    drafts?: AssistantDraftStore;
    runtime?: AssistantRuntime;
    getTrustBinding?: () => string | undefined;
    openJournal?: OpenKrJournal;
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

const canOpenC1 = (parent: BrowserWindow): boolean =>
  app.isReady() &&
  !app.commandLine.hasSwitch('no-sandbox') &&
  !parent.isDestroyed() &&
  !getIsLocked() &&
  !getIsQuiting();

export const canOpenAssistant = (
  parent: BrowserWindow,
  scope?: AssistantScope,
): scope is AssistantScope =>
  !!scope?.profileId &&
  Number.isSafeInteger(scope.generation) &&
  scope.generation >= 0 &&
  canOpenC1(parent);

const reusableDraft = (
  draft: AssistantWindowDraft | undefined,
  parent: BrowserWindow,
  scope: AssistantScope | undefined,
  context?: Readonly<AssistantDialogueContext>,
): AssistantWindowDraft | undefined =>
  draft &&
  scope &&
  !context?.verifiedDocument &&
  draft.parent === parent &&
  draft.parentFrame === parent.webContents.mainFrame &&
  isSameAssistantScope(draft.scope, scope) &&
  draft.krRef === context?.krRef
    ? draft
    : undefined;

const canOpenContext = (
  parent: BrowserWindow,
  scope: AssistantScope | undefined,
  context: Readonly<AssistantDialogueContext> | undefined,
  lifetime: Readonly<AssistantWindowLifetime> | undefined,
): boolean =>
  !lifetime?.signal.aborted &&
  (scope
    ? canOpenAssistant(parent, scope)
    : !!context?.profileSetup && canOpenC1(parent));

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
    const profileSetup = context?.profileSetup;
    if (!canOpenContext(parent, verifiedScope, context, lifetime)) return false;

    revokeCurrent?.();
    const scope = verifiedScope && { ...verifiedScope };
    const window = createC1Window(parent);
    const contents = window.webContents;
    const parentContents = parent.webContents;
    const parentFrame = parentContents.mainFrame;
    const krRef = context?.krRef;
    lastDraft = reusableDraft(lastDraft, parent, scope, context);
    const documentSessionId = randomUUID();
    let frame: WebFrameMain | undefined;
    let starting = true;
    let revoked = false;
    const profileCommands = createC1ProfileCommands(profileSetup, window, !scope);

    const markRevoked = (): void => {
      revoked = true;
      frame = undefined;
      profileCommands.cancel();
      credentials?.cancel();
      dialogue?.revoke();
    };

    const revoke = (): void => {
      markRevoked();
      if (!window.isDestroyed()) {
        window.destroy();
      }
    };
    revokeCurrent = revoke;

    const getLiveFrame = (): WebFrameMain | undefined => {
      const currentScope = getVerifiedScope();
      if (
        scope &&
        (!currentScope ||
          !isSameAssistantScope(scope, currentScope) ||
          (getTrustBinding && !getTrustBinding()))
      ) {
        markRevoked();
      }
      if (
        revoked ||
        lifetime?.signal.aborted ||
        !canOpenC1(parent) ||
        !frame ||
        contents.isDestroyed() ||
        frame.detached ||
        contents.mainFrame !== frame ||
        parentContents.mainFrame !== parentFrame ||
        frame.url !== PAGE_URL
      ) {
        return undefined;
      }
      return frame;
    };

    const getLiveSurface = (): AssistantSurface | undefined => {
      const senderFrame = getLiveFrame();
      return senderFrame && scope
        ? { senderFrame, documentSessionId, ...scope }
        : undefined;
    };

    const getAvailableSurface = (): AssistantSurface | undefined =>
      credentials?.pending() || profileCommands.pending() ? undefined : getLiveSurface();
    const dialogue =
      scope && runtime && 'readSource' in runtime
        ? createAssistantDialogue({ ...runtime, getLiveSurface: getAvailableSurface })
        : undefined;
    const broker =
      scope && runtime && !('readSource' in runtime)
        ? createAssistantConsentBroker({
            ...runtime,
            getLiveSurface: getAvailableSurface,
          })
        : undefined;
    const drafts =
      scope &&
      createC1Drafts({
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

    const credentials =
      scope &&
      createAssistantCredentialSetup({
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
      canSetCredential: credentials?.available() ?? false,
    });

    const openJournal = verifiedDocument?.openJournal;
    const runCommand = createC1Commands({
      dialogue,
      broker,
      drafts,
      profile: profileCommands,
      recoverMeasurements: async (sender, attemptId) => {
        const recover = verifiedDocument?.recover;
        if (!krRef || !drafts?.hasKeyResult() || !recover) return [];
        const result = await recover(krRef).catch(() => undefined);
        if (getAvailableSurface()?.senderFrame !== sender || !drafts.hasKeyResult())
          return [];
        return !attemptId || result?.some((receipt) => receipt.attemptId === attemptId)
          ? result
          : undefined;
      },
      openJournal: bindC1Journal(window, openJournal, getAvailableSurface, dialogue),
      getAvailability,
      setCredential: (credential) =>
        credentials?.set(credential) ?? Promise.resolve(false),
    });
    contents.ipc.handle(
      'assistant-exchange:c1',
      (event, command: unknown, value: unknown, ...extra: unknown[]) => {
        const sender = event.senderFrame;
        if (
          !sender ||
          event.sender !== contents ||
          sender !== getLiveFrame() ||
          credentials?.pending() ||
          profileCommands.pending()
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
      if (getLiveFrame()) {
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
