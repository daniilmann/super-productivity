import { app, powerMonitor, protocol } from 'electron';
import type { BrowserWindow, WebContents } from 'electron';
import type { KrReadAuthorityCapture } from '../../src/app/plugins/assistant-kr-readback-ports';
import { getIsLocked, getIsQuiting } from '../shared-state';
import { getPinnedAssistantRecipient, isSameAssistantScope } from './consent-broker';
import type { AssistantScope } from './consent-broker';
import { canOpenAssistant } from './host';
import type { AssistantExchange } from './host';
import { createKrHostChannel } from './kr-host-channel';
import { captureKrReadAuthority } from './kr-read-authority';
import type { KrLine } from './kr-host-protocol';
import { jcs, sha256 } from './kr-format';
import type { KrAttestation } from './kr-pair';
import { createKrSession } from './kr-session';
import type { AssistantRuntime } from './host';
import type { AssistantDialogueRuntime } from './dialogue-api';
import { readAssistantPluginAssets } from './plugin-assets';
import {
  createAssistantPluginDocument,
  ASSISTANT_PLUGIN_SCHEME,
} from './plugin-document';

const installedEntries = new WeakSet<WebContents>();

export const registerAssistantPluginScheme = (): void => {
  protocol.registerSchemesAsPrivileged([
    { scheme: ASSISTANT_PLUGIN_SCHEME, privileges: { standard: true, secure: true } },
  ]);
};

export interface AssistantKrBinding {
  readonly line: KrLine;
  readonly signerId: string;
  readonly publicKeySpki: string;
}

export interface AssistantProfilePort {
  getActiveScope: () => Readonly<AssistantScope> | undefined;
  getKrBinding?: () => AssistantKrBinding | undefined;
  getKrReadAuthority?: () => KrReadAuthorityCapture | undefined;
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
  kr?: {
    runtime: Pick<AssistantDialogueRuntime, 'getRecipient' | 'readCredential' | 'post'> &
      Pick<AssistantRuntime, 'credentialSetup'>;
    attestation(binding: AssistantKrBinding): KrAttestation | undefined;
  };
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

const readKrBinding = (
  scope: Readonly<AssistantScope>,
  getBinding?: AssistantProfilePort['getKrBinding'],
): AssistantKrBinding | undefined => {
  try {
    const binding = getBinding?.();
    if (!binding) return undefined;
    const {
      line: { lineId, httpsOrigin, accountId, profileId, generation },
      signerId,
      publicKeySpki,
    } = binding;
    const line = { lineId, httpsOrigin, accountId, profileId, generation };
    const url = new URL(httpsOrigin);
    if (
      !isSameAssistantScope(scope, line) ||
      url.protocol !== 'https:' ||
      url.origin !== httpsOrigin ||
      !lineId.trim() ||
      !accountId.trim() ||
      !signerId.trim() ||
      !publicKeySpki.trim()
    )
      return undefined;
    return { line, signerId, publicKeySpki };
  } catch {
    return undefined;
  }
};

const createAssistantPluginLoader = (
  parent: BrowserWindow,
  { profile, readArchive, verifyArchive, exchange, kr }: AssistantPluginPorts,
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
    let closeKr: (() => void) | undefined;
    let trustTimer: ReturnType<typeof setInterval> | undefined;
    const parentFrame = parentContents.mainFrame;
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
      clearInterval(trustTimer);
      closeKr?.();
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
      const binding = readKrBinding(scope, profile.getKrBinding);
      const bindingBytes = binding && jcs(binding);
      const documentScope = binding ? { ...scope, lineId: binding.line.lineId } : scope;
      const throughGeneration = profile.getDraftWipeThroughGeneration?.({ ...scope });
      const document = createAssistantPluginDocument(
        parent,
        assets,
        documentScope,
        getScope,
        revoke,
        throughGeneration,
      );
      closeDocument = document.close;
      const getLiveScope = (): AssistantScope | undefined =>
        document.isLive() ? getScope() : undefined;
      if (await document.verify()) {
        const readAuthority = (): KrReadAuthorityCapture | undefined =>
          binding && captureKrReadAuthority(binding.line, profile.getKrReadAuthority);
        const authority = readAuthority();
        const authorityBytes = authority && jcs(authority);
        const authorityDeadline =
          authority && performance.now() + Math.max(0, authority.until - Date.now());
        const zipSha256 = sha256(zip);
        const digestTrustBinding = (current?: AssistantKrBinding): string | undefined => {
          const recipient = kr && getPinnedAssistantRecipient(kr.runtime.getRecipient);
          return current && recipient
            ? sha256(jcs(['planner-assistant-trust-v1', current, recipient, zipSha256]))
            : undefined;
        };
        const trustBinding = digestTrustBinding(binding);
        const getTrustBinding = (): string | undefined =>
          getLiveScope() &&
          trustBinding &&
          digestTrustBinding(readKrBinding(scope, profile.getKrBinding)) === trustBinding
            ? trustBinding
            : undefined;
        let krRevoked = false;
        const bindingIsCurrent = (): boolean => {
          const current = readKrBinding(scope, profile.getKrBinding);
          const currentAuthority = readAuthority();
          return (
            !!getLiveScope() &&
            (!trustBinding || !!getTrustBinding()) &&
            !!current &&
            jcs(current) === bindingBytes &&
            (authorityDeadline === undefined || performance.now() < authorityDeadline) &&
            (currentAuthority && jcs(currentAuthority)) === authorityBytes
          );
        };
        const isKrLive = (): boolean => {
          krRevoked ||= !bindingIsCurrent();
          return !krRevoked;
        };
        const key = binding && kr?.attestation(binding);
        let runtime: AssistantRuntime | undefined;
        let readSource: ReturnType<typeof createKrSession>['readSource'] | undefined;
        let recover: ReturnType<typeof createKrSession>['recover'] | undefined;
        let transferRef: ReturnType<typeof createKrSession>['transferRef'] | undefined;
        if (binding && isKrLive()) {
          const channel = createKrHostChannel(
            parentContents,
            parentFrame,
            binding.line,
            isKrLive,
            authority,
          );
          const krSession = createKrSession(
            binding.line,
            key,
            channel,
            document.requestKr,
            isKrLive,
            lifetime.signal,
          );
          closeKr = () => {
            krRevoked = true;
            krSession.close();
          };
          document.setKrHost((request) => krSession.exit(request));
          recover = krSession.recover;
          readSource = krSession.readSource;
          transferRef = krSession.transferRef;
          if (key && kr && trustBinding) {
            runtime = {
              ...kr.runtime,
              ...krSession.measurements,
              readSource: krSession.readSource,
              registerOffered: krSession.registerOffered,
            };
          }
          trustTimer = setInterval(() => {
            if (!bindingIsCurrent()) revoke();
          }, 250);
        }
        const opened = await exchange.open(
          parent,
          getLiveScope,
          {
            krRef,
            verifiedDocument: {
              drafts: document.getDraftStore(),
              runtime,
              getTrustBinding: runtime && getTrustBinding,
              recover,
              readSource,
              transferRef,
              revokeKr: closeKr,
            },
          },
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
