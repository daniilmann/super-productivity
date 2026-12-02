import type { AssistantKrDisplay } from '@super-productivity/plugin-api';
import { PluginIframeMessageType } from '@super-productivity/plugin-api';
import { incompleteKrDisplay } from '../../../../electron/assistant-exchange/kr-projection-protocol';
import type { KrProjectionPreload } from '../../../../electron/assistant-exchange/kr-projection-protocol';

const KIND = 'watchAssistantKrProjection';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const port = (): KrProjectionPreload | undefined =>
  (
    window as Window & {
      plannerAssistantKrProjection?: KrProjectionPreload;
    }
  ).plannerAssistantKrProjection;

export const assistantKrWatchScript = (pluginId: string): string => {
  if (pluginId !== 'sp-telos' || !port()) return '';
  return `${KIND}: (receive, proposalId) => {
    const id = crypto.randomUUID();
    const message = (start) => window.parent.postMessage({
      type: '${PluginIframeMessageType.API_CALL}', method: '${KIND}', callId: id,
      bridgeToken, bridgeGeneration, documentBinding, args: [start, proposalId]
    }, '*');
    const onSnapshot = (event) => receive(event.detail);
    const close = () => {
      document.removeEventListener(id, onSnapshot);
      window.removeEventListener('pagehide', close);
      message(false);
    };
    document.addEventListener(id, onSnapshot);
    window.addEventListener('pagehide', close, { once: true });
    message(true);
    return close;
  },`;
};

type Receive = (display: AssistantKrDisplay) => void;

const listeners = new Set<Receive>();
let display = incompleteKrDisplay;
let stopWatching: (() => void) | undefined;
let revokedThrough = 0;

const publish = (next: AssistantKrDisplay): void => {
  display = next;
  for (const receive of listeners) receive(next);
};

export const revokeAssistantKrDisplay = (revision: string): void => {
  revokedThrough = Math.max(revokedThrough, Number(revision));
  if (display.revision !== null && Number(display.revision) <= revokedThrough)
    publish(incompleteKrDisplay);
};

const subscribe = (receive: Receive): (() => void) => {
  listeners.add(receive);
  receive(display);
  if (!stopWatching) {
    let sequence = 0;
    stopWatching = port()?.watch((update) => {
      if (update.sequence <= sequence) return;
      sequence = update.sequence;
      if (
        update.display.revision !== null &&
        Number(update.display.revision) <= revokedThrough
      )
        return;
      publish(update.display);
    });
  }
  return () => {
    listeners.delete(receive);
    if (!listeners.size) {
      stopWatching?.();
      stopWatching = undefined;
      display = incompleteKrDisplay;
    }
  };
};

const slots = new WeakMap<Document, Map<string, () => void>>();

export const replyToAssistantKrWatch = (
  event: MessageEvent<{ callId: unknown; args?: unknown[] }>,
  isCurrent: () => boolean,
): void => {
  if (!isCurrent()) return;
  const { callId, args } = event.data;
  if (
    typeof callId !== 'string' ||
    !ID.test(callId) ||
    !Array.isArray(args) ||
    args.length !== 2
  )
    return;
  const [start, proposalId] = args;
  if (
    typeof start !== 'boolean' ||
    (proposalId !== undefined && (typeof proposalId !== 'string' || !ID.test(proposalId)))
  )
    return;
  const target = (event.source as Window).document;
  const watchers = slots.get(target) ?? new Map<string, () => void>();
  slots.set(target, watchers);
  if (!start) {
    watchers.get(callId)?.();
    return;
  }
  if (watchers.has(callId)) return;
  const stop = subscribe((snapshot) => {
    if (!isCurrent()) return;
    const scoped =
      proposalId === undefined
        ? snapshot
        : {
            ...snapshot,
            history: snapshot.history.filter((row) => row.proposalId === proposalId),
            measurements: snapshot.measurements.filter(
              (fact) => fact.proposalId === proposalId,
            ),
          };
    target.dispatchEvent(new CustomEvent(callId, { detail: structuredClone(scoped) }));
  });
  const timer = setInterval(() => {
    if (!isCurrent()) close();
  }, 250);
  const close = (): void => {
    clearInterval(timer);
    watchers.delete(callId);
    stop();
  };
  watchers.set(callId, close);
};
