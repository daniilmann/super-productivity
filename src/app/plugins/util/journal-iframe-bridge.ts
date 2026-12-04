import * as weeklyDocument from '../weekly-task-document';
import { documentBoundPluginCall } from './reply-to-document-bound-call';
import { PluginIframeMessageType } from '@super-productivity/plugin-api';
import type { PluginIframeConfig } from './plugin-iframe.util';
import type { Injector } from '@angular/core';
import type {
  JournalDraftGrantV1,
  JournalProfileBindingV1,
} from '../../../../packages/plugin-api/src/journal-profile';
import type { PluginInstance } from '../plugin-api.model';
import type { JournalDocumentRegistration } from '../journal-plugin-runtime';

const CONNECT = 'sp-journal-document';
const API_METHODS = [
  'getJournalProfileCapability',
  'getJournalCaptureState',
  'getJournalSaveReceipt',
  'openJournalDraftConnection',
  'reserveJournalDraftGrant',
  'releaseJournalDraftGrant',
  'reportJournalDraftGrant',
] as const;
type Method = (typeof API_METHODS)[number];

const isJournalIframeMethod = (method: unknown): method is Method =>
  API_METHODS.some((name) => name === method);

export const isPersistenceCall = (method: unknown): boolean =>
  method === 'getSyncedDataSaveState' || isJournalIframeMethod(method);

export interface JournalIframeOrigin {
  readonly instance: PluginInstance;
  readonly bridgeToken: string;
  readonly bridgeGeneration: number;
  getFrame(): HTMLIFrameElement | null;
  isMounted(): boolean;
  triggerSync(): Promise<void>;
}

interface DocumentConnection {
  document: Document;
  bridgeToken: string;
  documentBinding: string;
  isReceiptBindingCurrent?: (binding: JournalProfileBindingV1) => boolean;
  consume?: (
    binding: JournalProfileBindingV1,
    grant: JournalDraftGrantV1,
  ) => IDBTransaction | null;
}

export interface JournalIframeBridge {
  lookup(
    source: MessageEventSource | null,
    binding: unknown,
  ): JournalDocumentRegistration | undefined;
  close(): void;
}

export const mountJournalIframe = async (
  injector: Injector,
  host: HTMLElement,
  origin: JournalIframeOrigin,
): Promise<JournalIframeBridge> => {
  const { JournalPluginRuntime } = await import('../journal-plugin-runtime');
  const runtime = injector.get(JournalPluginRuntime);
  let current: { registration: JournalDocumentRegistration; binding: string } | undefined;

  const register = (event: Event): void => {
    const frame = origin.getFrame();
    const detail = (event as CustomEvent<DocumentConnection | undefined>).detail;
    if (
      !detail ||
      !origin.isMounted() ||
      !frame ||
      event.target !== frame ||
      detail.bridgeToken !== origin.bridgeToken ||
      frame.contentDocument !== detail.document ||
      !detail.documentBinding ||
      detail.document.documentElement.getAttribute('data-sp-save-document') !==
        detail.documentBinding
    )
      return;

    current?.registration.close();
    const registration = runtime.register({
      frame,
      document: detail.document,
      bridgeGeneration: origin.bridgeGeneration,
      documentBinding: detail.documentBinding,
      instance: origin.instance,
      isMounted: () => origin.getFrame() === frame && origin.isMounted(),
      triggerSync: () => origin.triggerSync(),
    });
    current = { registration, binding: detail.documentBinding };
    detail.isReceiptBindingCurrent = (binding) =>
      registration.api.isJournalReceiptBindingCurrent(binding);
    detail.consume = (binding, grant) =>
      registration.api.consumeJournalDraftGrant(binding, grant);
  };
  host.addEventListener(CONNECT, register);
  return {
    lookup: (source, binding) =>
      current &&
      current.binding === binding &&
      origin.getFrame()?.contentWindow === source &&
      current.registration.isCurrent()
        ? current.registration
        : undefined,
    close: () => {
      host.removeEventListener(CONNECT, register);
      current?.registration.close();
      current = undefined;
    },
  };
};

export const journalIframeConnectionScript = (): string => `
  const sourceDocument = document;
  const connection = { document: sourceDocument, bridgeToken, documentBinding };
  window.frameElement?.dispatchEvent(new CustomEvent('${CONNECT}', {
    bubbles: true,
    detail: connection
  }));
`;

export const journalIframeMethodsScript = (): string => `
  ...Object.fromEntries(${JSON.stringify(API_METHODS)}.map((method) => [
    method, (...args) => callApi(method, args, true)
  ])),
  isJournalReceiptBindingCurrent: (binding) =>
    connection.isReceiptBindingCurrent?.(binding) ?? false,
  consumeJournalDraftGrant: (binding, grant) =>
    connection.consume?.(binding, grant) ?? null,
`;

export const callJournalIframeMethod = async (
  registration: JournalDocumentRegistration,
  method: Method,
  args: unknown[],
  respond: (result: unknown) => void,
): Promise<void> => {
  if (method === 'getJournalSaveReceipt') {
    const [binding, address] = args as Parameters<
      JournalDocumentRegistration['api']['getJournalSaveReceipt']
    >;
    await registration.api.getJournalSaveReceipt(binding, address, respond);
    return;
  }
  const result: unknown = await Reflect.apply(registration.api[method], undefined, args);
  respond(result);
};

export const journalIframeResponseGuard = (enabled: boolean | undefined): string =>
  enabled
    ? '(!resolver.documentBound || (data.documentBinding === documentBinding && window.frameElement?.contentDocument === sourceDocument))'
    : 'true';

// Kept separate from ordinary bridge calls because the reply is issued by the
// persistence reader at its final publication check.
export const handleIframePersistenceCall = async (
  event: MessageEvent,
  config: PluginIframeConfig,
  isCurrent: () => boolean,
): Promise<void> => {
  const {
    method,
    documentBinding,
    callId,
    args = [],
  } = event.data as {
    method: unknown;
    callId: unknown;
    documentBinding?: unknown;
    args?: unknown[];
  };
  if (!isCurrent()) return;
  const source = event.source as Window;
  const reply = (type: PluginIframeMessageType, fields: object): void => {
    if (!isCurrent()) return;
    const binding = isJournalIframeMethod(method) ? { documentBinding } : {};
    source.postMessage({ type, callId, ...binding, ...fields }, '*');
  };
  const respond = (result: unknown): void => {
    reply(PluginIframeMessageType.API_RESPONSE, { result });
  };

  try {
    if (method === 'getSyncedDataSaveState') {
      await config.boundMethods?.getSyncedDataSaveState(args[0], respond);
    } else if (isJournalIframeMethod(method)) {
      const current = config.journal?.lookup(source, documentBinding);
      if (current) await callJournalIframeMethod(current, method, args, respond);
    }
  } catch (error) {
    reply(PluginIframeMessageType.API_ERROR, {
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
};

export const forwardPluginIframeMessage = async (
  event: MessageEvent,
  config: PluginIframeConfig,
): Promise<void> => {
  const { documentBinding, messageId, message } = event.data as {
    documentBinding?: unknown;
    messageId: unknown;
    message: unknown;
  };
  const source = event.source as Window;
  const marked = documentBinding !== undefined;
  const current = config.journal?.lookup(source, documentBinding);
  if (marked && !current) return;
  const journal = current?.forward();
  const reply = (type: PluginIframeMessageType, fields: object): void => {
    if (!marked || current?.isCurrent()) {
      source.postMessage(
        { type, messageId, ...(marked ? { documentBinding } : {}), ...fields },
        '*',
      );
    }
  };

  try {
    const bridge = config.pluginBridge;
    const result = journal
      ? await bridge.sendMessageToPlugin(config.pluginId, message, journal)
      : await bridge.sendMessageToPlugin(config.pluginId, message);
    reply(PluginIframeMessageType.MESSAGE_RESPONSE, { result });
  } catch (error) {
    reply(PluginIframeMessageType.MESSAGE_ERROR, {
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  } finally {
    journal?.close();
  }
};

export const dispatchIframeMessage = (
  event: MessageEvent<unknown>,
  config: import('./plugin-iframe.util').PluginIframeConfig,
  isCurrent?: () => boolean,
): Promise<void> | undefined => {
  const weeklyMessage = weeklyDocument.dispatchDocumentMessage(event, config, isCurrent);
  if (weeklyMessage) return weeklyMessage;
  const data = event.data as { type: unknown; callId: unknown; method: unknown };
  if (
    data.type === PluginIframeMessageType.API_CALL &&
    data.callId &&
    isBoundIframeCall(data.method)
  ) {
    return handleBoundIframeCall(event, config, isCurrent ?? (() => false));
  }
  return undefined;
};

export const isBoundIframeCall = (method: unknown): boolean =>
  isPersistenceCall(method) || documentBoundPluginCall.matches(method);

export const handleBoundIframeCall = async (
  event: MessageEvent<unknown>,
  config: PluginIframeConfig,
  isCurrent: () => boolean,
): Promise<void> => {
  const data = event.data;
  if (typeof data !== 'object' || data === null || !('method' in data)) return;
  const method = data.method;
  if (isPersistenceCall(method)) {
    await handleIframePersistenceCall(event, config, isCurrent);
    return;
  }
  if (documentBoundPluginCall.matches(method)) {
    if (
      !('callId' in data) ||
      (typeof data.callId !== 'string' && typeof data.callId !== 'number') ||
      ('args' in data && data.args !== undefined && !Array.isArray(data.args))
    )
      return;
    const boundEvent = event as MessageEvent<{
      method: typeof method;
      callId: string | number;
      args?: unknown[];
    }>;
    try {
      await documentBoundPluginCall.reply(boundEvent, config, isCurrent);
    } catch (error) {
      if (isCurrent())
        (event.source as Window | null)?.postMessage(
          {
            type: PluginIframeMessageType.API_ERROR,
            callId: data.callId,
            error: error instanceof Error ? error.message : 'Unknown error',
          },
          '*',
        );
    }
  }
};
