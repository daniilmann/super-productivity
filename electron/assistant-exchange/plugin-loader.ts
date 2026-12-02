import { app, powerMonitor } from 'electron';
import type { BrowserWindow, WebContents } from 'electron';
import type { KrReadAuthorityCapture } from '../../src/app/plugins/assistant-kr-readback-ports';
import { getIsLocked, getIsQuiting } from '../shared-state';
import { getPinnedAssistantRecipient, isSameAssistantScope } from './consent-broker';
import type { AssistantScope } from './consent-broker';
import { canOpenAssistant } from './host';
import type { AssistantExchange } from './host';
import { checkKrStockPairing, createKrHostChannel } from './kr-host-channel';
import { captureKrReadAuthority, readKrBinding } from './kr-read-authority';
import type { KrLine } from './kr-host-protocol';
import type { KrOwnerProfile } from './kr-profile';
import { createKrProfileSetup } from './kr-profile-setup';
import type { KrPublicRegistry } from './kr-public-registry';
import { jcs, sha256 } from './kr-format';
import type { KrAttestation } from './kr-pair';
import { installKrProjectionWatch } from './kr-projection-watch';
import type { OpenKrJournal } from './kr-projection-watch';
import { createKrSession } from './kr-session';
import type { AssistantRuntime } from './host';
import type { AssistantDialogueRuntime } from './dialogue-api';
import { readAssistantPluginAssets } from './plugin-assets';
import { installAssistantArchiveOffer } from './plugin-archive-ipc';
import type { AssistantPluginArchiveStore } from './plugin-archive-store';
import { createAssistantPluginDocument } from './plugin-document';

export { registerAssistantPluginScheme } from './plugin-document';

const installedEntries = new WeakSet<WebContents>();

export interface AssistantKrBinding {
  readonly line: KrLine;
  readonly signerId: string;
  readonly publicKeySpki: string;
}

export interface AssistantProfilePort {
  getActiveScope: () => Readonly<AssistantScope> | undefined;
  getKrBinding?: () => AssistantKrBinding | undefined;
  getKrReadAuthority?: () => KrReadAuthorityCapture | undefined;
  getKrRegistry?: () => KrPublicRegistry | undefined;
  // Notify synchronously on every change (including removal or reactivation).
  onScopeChanged: (invalidate: () => void) => () => void;
  // The trusted profile supplies its durable, owner-confirmed wipe boundary.
  getDraftWipeThroughGeneration?: (scope: Readonly<AssistantScope>) => number | undefined;
}

export interface AssistantPluginPorts {
  profile: AssistantProfilePort;
  ownerProfile?: KrOwnerProfile;
  stockPage?: string;
  archive?: AssistantPluginArchiveStore;
  readArchive: () => Promise<Uint8Array | undefined>;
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
  const journal =
    ports?.stockPage && installKrProjectionWatch(parent, ports, ports.stockPage);
  const open = ports && createAssistantPluginLoader(parent, ports, journal || undefined);
  if (ports?.archive && ports.stockPage)
    installAssistantArchiveOffer(contents, ports.stockPage, ports.archive);
  contents.ipc.handle(
    'assistant-plugin:request-open',
    (event, krRef: unknown, ...extra: unknown[]) => {
      if (
        !open ||
        event.sender !== contents ||
        !event.senderFrame ||
        event.senderFrame !== contents.mainFrame ||
        (ports.stockPage && event.senderFrame.url.split('#', 1)[0] !== ports.stockPage) ||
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
  {
    profile,
    ownerProfile,
    archive,
    readArchive,
    verifyArchive,
    exchange,
    kr,
  }: AssistantPluginPorts,
  openJournal?: OpenKrJournal,
): ((krRef?: string) => Promise<boolean>) => {
  const parentContents = parent.webContents;
  let active: Promise<boolean> | undefined;

  const open = async (
    krRef: string | undefined,
    forget: () => void,
  ): Promise<boolean> => {
    ownerProfile?.refresh();
    const currentScope = profile.getActiveScope();
    const lifetime = new AbortController();
    let closeDocument: (() => void) | undefined;
    let closeKr: (() => void) | undefined;
    let trustTimer: ReturnType<typeof setInterval> | undefined;
    const parentFrame = parentContents.mainFrame;
    let unsubscribe: (() => void) | undefined;
    const checkStock = (
      authority: KrReadAuthorityCapture,
      signal: AbortSignal,
    ): Promise<boolean> =>
      checkKrStockPairing(
        parentContents,
        parentFrame,
        authority,
        () =>
          !signal.aborted && !getIsLocked() && !getIsQuiting() && !parent.isDestroyed(),
      );
    const profileSetup =
      ownerProfile &&
      createKrProfileSetup(
        ownerProfile,
        async (authority, signal) =>
          !!verifyArchive(await readArchive().catch(() => undefined)) &&
          (await checkStock(authority, signal)),
        archive,
      );
    const windowLifetime = {
      signal: lifetime.signal,
      onClosed: () => {
        revoke();
      },
    };

    const scope = currentScope && { ...currentScope };
    const getScope = (): AssistantScope | undefined => {
      if (!scope || lifetime.signal.aborted || getIsLocked() || getIsQuiting()) {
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
      unsubscribe = profile.onScopeChanged(revoke);
      if (lifetime.signal.aborted) {
        unsubscribe();
        return false;
      }
      parentContents.on('did-start-navigation', onParentNavigation);
      parent.once('closed', revoke);
      app.on('before-quit', revoke);
      powerMonitor.on('lock-screen', revoke);
      powerMonitor.on('suspend', revoke);
      const openSetup = async (): Promise<boolean> => {
        if (
          profileSetup &&
          !lifetime.signal.aborted &&
          (await exchange.open(parent, () => undefined, { profileSetup }, windowLifetime))
        )
          return true;
        revoke();
        return false;
      };
      const canUseStockScope = async (): Promise<boolean> => {
        if (!ownerProfile) return true;
        const captured = ownerProfile.getKrReadAuthority?.();
        return !!captured && checkStock(captured, lifetime.signal);
      };
      if (!canOpenAssistant(parent, scope) || !(await canUseStockScope()))
        return await openSetup();

      const zip = verifyArchive(await readArchive().catch(() => undefined));
      if (!zip || !getScope()) return await openSetup();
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
        const recheckBinding = (): boolean => {
          if (!bindingIsCurrent()) revoke();
          return !lifetime.signal.aborted;
        };
        const isKrLive = (): boolean => !krRevoked && recheckBinding();
        const key = binding && kr?.attestation(binding);
        let runtime: AssistantRuntime | undefined;
        let readSource: ReturnType<typeof createKrSession>['readSource'] | undefined;
        let recover: ReturnType<typeof createKrSession>['recover'] | undefined;
        let transferRef: ReturnType<typeof createKrSession>['transferRef'] | undefined;
        if (binding && bindingIsCurrent()) {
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
          if (!isKrLive()) {
            closeKr();
            return false;
          }
          document.setKrHost((request) => krSession.exit(request));
          if (authority && profile.getKrRegistry) {
            document.setKrEvidence(async (request) => {
              if (!isKrLive()) return undefined;
              if (request.operation === 'read-registry') {
                if (
                  (await channel.request({ operation: 'isCurrent' })) !== true ||
                  !isKrLive()
                )
                  return undefined;
                const registry = profile.getKrRegistry?.();
                return registry?.revision === authority.registryRevision
                  ? registry
                  : undefined;
              }
              return request.operation === 'observe'
                ? channel.request({ operation: 'observe' })
                : channel.request({
                    operation: 'checkObservation',
                    observationId: request.observationId,
                  });
            });
          }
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
          let stockCheckPending = false;
          let nextStockCheck = 0;
          trustTimer = setInterval(() => {
            if (!recheckBinding()) return;
            if (
              ownerProfile &&
              !stockCheckPending &&
              performance.now() >= nextStockCheck
            ) {
              ownerProfile.refresh();
              if (!recheckBinding()) return;
              nextStockCheck = performance.now() + 1_000;
              stockCheckPending = true;
              void channel
                .request({ operation: 'isCurrent' })
                .then((current) => {
                  if (current !== true) revoke();
                }, revoke)
                .finally(() => {
                  stockCheckPending = false;
                });
            }
          }, 250);
        }
        const opened = await exchange.open(
          parent,
          getLiveScope,
          {
            krRef,
            profileSetup,
            verifiedDocument: {
              drafts: document.getDraftStore(),
              runtime,
              getTrustBinding: runtime && getTrustBinding,
              recover,
              openJournal: authority && openJournal,
              readSource,
              transferRef,
              revokeKr: closeKr,
            },
          },
          windowLifetime,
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
