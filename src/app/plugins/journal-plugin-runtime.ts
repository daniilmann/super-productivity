import { inject, Injectable } from '@angular/core';
import type {
  JournalCaptureAddressV1,
  JournalCaptureOutcomeV1,
  JournalExecutorApiV1,
  JournalMessageContextV1,
  JournalProfileBindingV1,
  JournalProfileCapabilityV1,
  JournalReceiptV1,
  JournalViewApiV1,
} from '../../../packages/plugin-api/src/journal-profile';
import { WEB_JOURNAL_PROFILE } from '../imex/sync/web-journal-profile';
import type { PluginInstance } from './plugin-api.model';
import { JournalDraftGrants } from './journal-draft-grants';
import { JournalProfileAdapter } from './journal-profile-adapter';
import type { JournalCaptureV1 } from './journal-profile-capture';

export interface JournalForwardedMessage {
  readonly instance: PluginInstance;
  readonly context: JournalMessageContextV1;
  readonly executor: JournalExecutorApiV1;
  isCurrent(): boolean;
  close(): void;
}

export interface JournalDocumentOrigin {
  readonly frame: HTMLIFrameElement;
  readonly document: Document;
  readonly bridgeGeneration: number;
  readonly documentBinding: string;
  readonly instance: PluginInstance;
  isMounted(): boolean;
  triggerSync(): Promise<void>;
}

export interface JournalDocumentRegistration {
  api: Omit<JournalViewApiV1, 'getJournalSaveReceipt'> &
    Pick<JournalCaptureV1, 'getJournalSaveReceipt'>;
  forward(): JournalForwardedMessage | undefined;
  isCurrent(): boolean;
  close(): void;
}

interface ViewBinding {
  readonly token: JournalProfileBindingV1;
  readonly generation: string;
  readonly capture: JournalCaptureV1;
  readonly messages: Set<JournalProfileBindingV1>;
  isCurrent(): boolean;
}

const UNKNOWN = { state: 'unknown' } as const;
const REJECTED: JournalCaptureOutcomeV1 = {
  state: 'rejected',
  code: 'profile-precondition',
};

@Injectable({ providedIn: 'root' })
export class JournalPluginRuntime {
  private readonly _profile = inject(WEB_JOURNAL_PROFILE, { optional: true });
  private readonly _adapter = inject(JournalProfileAdapter);
  private readonly _documents = new WeakMap<Document, JournalDocumentRegistration>();
  private readonly _messages = new Map<
    JournalProfileBindingV1,
    { instance: PluginInstance; view: ViewBinding }
  >();

  register(origin: JournalDocumentOrigin): JournalDocumentRegistration {
    this._documents.get(origin.document)?.close();
    const isCurrent = (): boolean =>
      this._documents.get(origin.document) === registration &&
      origin.isMounted() &&
      origin.frame.isConnected &&
      origin.frame.contentDocument === origin.document &&
      origin.document.documentElement.getAttribute('data-sp-save-document') ===
        origin.documentBinding;
    let view: ViewBinding | undefined;
    const revokeView = (): void => {
      if (!view) return;
      for (const binding of view.messages) this._messages.delete(binding);
      view.messages.clear();
      view = undefined;
      drafts.close();
    };
    const getView = (generation: string): ViewBinding => {
      if (view?.generation === generation) return view;
      revokeView();
      view = this._createViewBinding(origin, generation, isCurrent);
      return view;
    };
    const findView = (binding: JournalProfileBindingV1): ViewBinding | undefined =>
      view?.token === binding && view.isCurrent() ? view : undefined;
    const canSettleDrafts = (): boolean =>
      !!view && isCurrent() && this._profile?.settlingDraftGeneration === view.generation;
    const drafts = new JournalDraftGrants(
      (binding) => findView(binding)?.generation,
      (generation, settled) =>
        this._profile?.reserveLocalAppend(generation, settled, () => settled) === true,
      (binding) => view?.token === binding && canSettleDrafts(),
    );
    const registration: JournalDocumentRegistration = {
      api: {
        getJournalProfileCapability: () => {
          const captureGeneration = this._profile?.captureGeneration;
          const generation = captureGeneration ?? this._profile?.pausedDraftGeneration;
          if (!isCurrent() || !generation) {
            if (!canSettleDrafts()) revokeView();
            const reason =
              isCurrent() && this._profile?.isReplacingState ? 'transition' : 'scope';
            return Promise.resolve({ version: 1, state: 'closed', reason });
          }
          const current = getView(generation);
          const capability: JournalProfileCapabilityV1 = {
            version: 1,
            state: 'ready',
            binding: current.token,
            sync: captureGeneration ? 'ready' : 'paused',
          };
          return Promise.resolve(capability);
        },
        getJournalCaptureState: (binding, address) => {
          const current = findView(binding);
          return current
            ? current.capture.getJournalCaptureState(current.token, address)
            : Promise.resolve({
                address,
                capture: UNKNOWN,
                current: { state: 'unread' },
              });
        },
        getJournalSaveReceipt: (binding, address, respond) => {
          const current = findView(binding);
          return current
            ? current.capture.getJournalSaveReceipt(current.token, address, respond)
            : this._unknownReceipt(address, respond);
        },
        isJournalReceiptBindingCurrent: (binding) => {
          const current = findView(binding);
          return (
            current !== undefined &&
            this._profile?.captureGeneration === current.generation
          );
        },
        openJournalDraftConnection: (binding) => drafts.open(binding),
        reserveJournalDraftGrant: (binding, connection, operation) =>
          drafts.reserve(binding, connection, operation),
        consumeJournalDraftGrant: (binding, grant) => drafts.consume(binding, grant),
        releaseJournalDraftGrant: (binding, grant) => drafts.release(binding, grant),
        reportJournalDraftGrant: (binding, grant, outcome) =>
          drafts.report(binding, grant, outcome),
      },
      forward: () => {
        if (!isCurrent()) return undefined;
        const generation = this._profile?.captureGeneration;
        if (!generation) return undefined;
        return this._forward(origin.instance, getView(generation));
      },
      isCurrent,
      close: () => {
        if (this._documents.get(origin.document) !== registration) return;
        this._documents.delete(origin.document);
        revokeView();
      },
    };
    this._documents.set(origin.document, registration);
    return registration;
  }

  private _createViewBinding(
    origin: JournalDocumentOrigin,
    generation: string,
    isMounted: () => boolean,
  ): ViewBinding {
    const token = crypto.randomUUID() as JournalProfileBindingV1;
    const isCurrent = (): boolean =>
      isMounted() &&
      (this._profile?.captureGeneration ?? this._profile?.pausedDraftGeneration) ===
        generation;
    return {
      token,
      generation,
      isCurrent,
      messages: new Set(),
      capture: this._adapter.createCapture({
        binding: token,
        generation,
        isCurrent,
        triggerSync: () => {
          if (isCurrent()) void origin.triggerSync().catch(() => undefined);
        },
      }),
    };
  }

  private _forward(instance: PluginInstance, view: ViewBinding): JournalForwardedMessage {
    const journalBinding = crypto.randomUUID() as JournalProfileBindingV1;
    const message = { instance, view };
    this._messages.set(journalBinding, message);
    view.messages.add(journalBinding);
    const lookup = (binding: JournalProfileBindingV1): ViewBinding | undefined => {
      const current = this._messages.get(binding);
      return current?.instance === instance && current.view.isCurrent()
        ? current.view
        : undefined;
    };
    return {
      instance,
      context: { journalBinding },
      isCurrent: () => lookup(journalBinding) === view,
      executor: {
        validateJournalProfileBinding: (binding) => Promise.resolve(!!lookup(binding)),
        captureJournalWrite: (binding, request) => {
          const current = lookup(binding);
          return current
            ? current.capture.captureJournalWrite(current.token, request)
            : Promise.resolve(REJECTED);
        },
      },
      close: () => {
        this._messages.delete(journalBinding);
        view.messages.delete(journalBinding);
      },
    };
  }

  private _unknownReceipt(
    address: JournalCaptureAddressV1,
    respond?: (receipt: JournalReceiptV1) => void,
  ): Promise<JournalReceiptV1> {
    const result: JournalReceiptV1 = { address, sync: 'ok', receipt: UNKNOWN };
    respond?.(result);
    return Promise.resolve(result);
  }
}
