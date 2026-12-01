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
  getPinnedAssistantRecipient,
  isSameAssistantRecipient,
  isSameAssistantScope,
} from './consent-broker';
import type {
  AssistantExchangePorts,
  AssistantRecipient,
  AssistantScope,
  AssistantSurface,
} from './consent-broker';
import type { AssistantDialogueRuntime } from './assistant-dialogue';
import { createMacAssistantRuntime } from './mac-keychain';
import type { AssistantC1Api, AssistantC1Availability } from './surface-api';

interface AssistantCredentialSetup {
  confirmPresence: (
    scope: Readonly<AssistantScope>,
    recipient: Readonly<AssistantRecipient>,
    signal: AbortSignal,
  ) => Promise<boolean>;
  writeCredential: (
    scope: Readonly<AssistantScope>,
    recipient: Readonly<AssistantRecipient>,
    credential: string,
    signal: AbortSignal,
  ) => void | Promise<void>;
}

export type AssistantRuntime = (AssistantExchangePorts | AssistantDialogueRuntime) & {
  credentialSetup?: AssistantCredentialSetup;
};

interface AssistantDialogueContext {
  krRef?: string;
}

interface AssistantWindowLifetime {
  signal: AbortSignal;
  onClosed: () => void;
}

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
  pathToFileURL(join(__dirname, 'surface.css')).href,
]);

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
  runtime?: AssistantRuntime,
): AssistantExchange => {
  let revokeCurrent: (() => void) | undefined;
  let lastDraft: AssistantWindowDraft | undefined;

  const open: AssistantExchange['open'] = async (
    parent,
    getVerifiedScope,
    context,
    lifetime,
  ) => {
    const verifiedScope = getVerifiedScope();
    if (
      !verifiedScope ||
      !verifiedScope.profileId ||
      !Number.isSafeInteger(verifiedScope.generation) ||
      !app.isReady() ||
      app.commandLine.hasSwitch('no-sandbox') ||
      parent.isDestroyed() ||
      lifetime?.signal.aborted ||
      getIsLocked() ||
      getIsQuiting()
    ) {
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
      (lastDraft.parent !== parent ||
        lastDraft.parentFrame !== parentFrame ||
        !isSameAssistantScope(lastDraft.scope, scope) ||
        lastDraft.krRef !== krRef)
    ) {
      lastDraft = undefined;
    }
    let pendingRestore = lastDraft?.text;
    const documentSessionId = randomUUID();
    let frame: WebFrameMain | undefined;
    let starting = true;
    let revoked = false;
    let changingCredential: AbortController | undefined;

    const markRevoked = (): void => {
      revoked = true;
      frame = undefined;
      changingCredential?.abort();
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
        revoked ||
        getIsLocked() ||
        getIsQuiting() ||
        !frame ||
        contents.isDestroyed() ||
        frame.detached ||
        contents.mainFrame !== frame ||
        frame.url !== PAGE_URL ||
        !currentScope ||
        !isSameAssistantScope(scope, currentScope)
      ) {
        return undefined;
      }
      return { senderFrame: frame, documentSessionId, ...scope };
    };

    const getAvailableSurface = (): AssistantSurface | undefined =>
      changingCredential ? undefined : getLiveSurface();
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

    const getDialogue = async (
      sender: WebFrameMain,
    ): Promise<Awaited<ReturnType<AssistantC1Api['dialogue']>>> => {
      const restore = pendingRestore;
      pendingRestore = undefined;
      if (restore !== undefined) {
        const restored = await dialogue?.updateDraft(sender, { text: restore, krRef });
        if (
          !restored &&
          lastDraft?.text === restore &&
          getAvailableSurface()?.senderFrame === sender
        ) {
          lastDraft = undefined;
        }
      }
      return dialogue?.getDialogue(sender);
    };

    const previewDialogue = async (
      sender: WebFrameMain,
      text: string,
    ): Promise<Awaited<ReturnType<AssistantC1Api['preview']>>> => {
      pendingRestore = undefined;
      const historyTurnIds = dialogue
        ?.getDialogue(sender)
        ?.turns.flatMap(({ response, turnId }) => (response ? [turnId] : []));
      const preview = await dialogue?.updateDraft(sender, {
        text,
        krRef,
        historyTurnIds,
      });
      if (preview && getAvailableSurface()?.senderFrame === sender) {
        lastDraft = { parent, parentFrame, scope, krRef, text };
      }
      return preview;
    };

    const setCredential = async (credential: string): Promise<boolean> => {
      const setup = runtime?.credentialSetup;
      const recipient = runtime && getPinnedAssistantRecipient(runtime.getRecipient);
      if (!setup || !recipient || changingCredential || !credential.trim()) {
        return false;
      }
      const attempt = new AbortController();
      changingCredential = attempt;
      broker?.revokeCurrentPreview();
      dialogue?.revoke();
      try {
        if (!(await setup.confirmPresence({ ...scope }, recipient, attempt.signal))) {
          return false;
        }
        const currentRecipient = getPinnedAssistantRecipient(runtime.getRecipient);
        if (
          !getLiveSurface() ||
          !currentRecipient ||
          !isSameAssistantRecipient(recipient, currentRecipient) ||
          attempt.signal.aborted
        ) {
          return false;
        }
        await setup.writeCredential({ ...scope }, recipient, credential, attempt.signal);
        return !!getLiveSurface();
      } catch {
        return false;
      } finally {
        attempt.abort();
        changingCredential = undefined;
      }
    };

    const getAvailability = async (): Promise<AssistantC1Availability> => ({
      ...((await (dialogue ?? broker)?.getAvailability()) ??
        assistantUnavailable('adapter-unavailable')),
      canSetCredential:
        !!runtime?.credentialSetup && !!getPinnedAssistantRecipient(runtime.getRecipient),
    });

    contents.ipc.handle(
      'assistant-exchange:c1',
      (event, command: unknown, value: unknown, ...extra: unknown[]) => {
        const sender = event.senderFrame;
        if (
          !sender ||
          event.sender !== contents ||
          sender !== getLiveSurface()?.senderFrame ||
          changingCredential
        ) {
          return undefined;
        }
        switch (command) {
          case 'availability':
            return getAvailability();
          case 'dialogue':
            return getDialogue(sender);
          case 'preview':
            if (typeof value !== 'string') {
              return undefined;
            }
            return dialogue
              ? previewDialogue(sender, value)
              : broker?.createPreview(sender, value);
          case 'cancel':
            pendingRestore = undefined;
            if (dialogue) {
              dialogue.cancel(sender);
            } else {
              broker?.revokeCurrentPreview();
            }
            return undefined;
          case 'send':
            return typeof value === 'string'
              ? (dialogue ?? broker)?.send(sender, value)
              : undefined;
          case 'status':
            return typeof value === 'string'
              ? (dialogue ?? broker)?.getStatus(sender, value)
              : undefined;
          case 'set-credential':
            return extra.length === 0 && typeof value === 'string' && value.length <= 4096
              ? setCredential(value)
              : false;
          default:
            return undefined;
        }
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

export const createMacAssistantExchange = (
  transport: Omit<AssistantExchangePorts, 'readCredential'>,
): AssistantExchange => createAssistantExchange(createMacAssistantRuntime(transport));

export const assistantExchange = createAssistantExchange();
