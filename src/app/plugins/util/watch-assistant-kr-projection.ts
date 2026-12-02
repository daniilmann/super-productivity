import { PluginIframeMessageType } from '@super-productivity/plugin-api';
import type {
  KrBlockLayout,
  KrBlockList,
  KrBlockPlacement,
  KrProjectionPreload,
} from '../../../../electron/assistant-exchange/kr-projection-protocol';

const KIND = 'watchAssistantKrBlocks';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const port = (): KrProjectionPreload | undefined =>
  (
    window as Window & {
      plannerAssistantKrProjection?: KrProjectionPreload;
    }
  ).plannerAssistantKrProjection;

export const assistantKrBlocksScript = (pluginId: string): string => {
  if (pluginId !== 'sp-telos' || !port()) return '';
  return `${KIND}: (list, receive) => {
    const id = crypto.randomUUID();
    let closed = false;
    let version = 0;
    const set = (next) => window.parent.postMessage({
      type: '${PluginIframeMessageType.API_CALL}', method: '${KIND}', callId: id,
      bridgeToken, bridgeGeneration, documentBinding, args: [++version, next]
    }, '*');
    const onLayout = ({ detail }) => {
      if (!closed && detail.version === version) receive(detail.layout);
    };
    const close = () => {
      if (closed) return;
      closed = true;
      document.removeEventListener(id, onLayout);
      window.removeEventListener('pagehide', close);
      set(null);
    };
    document.addEventListener(id, onLayout);
    window.addEventListener('pagehide', close, { once: true });
    set(list);
    return { close, update: (manual) => { if (!closed) set({ ...list, manual }); } };
  },`;
};

const verticalClip = (element: Element): { top: number; bottom: number } => {
  const owner = element.ownerDocument.defaultView;
  let top = 0;
  let bottom = owner?.innerHeight ?? 0;
  for (
    let ancestor = element.parentElement;
    ancestor;
    ancestor = ancestor.parentElement
  ) {
    if (owner?.getComputedStyle(ancestor).overflowY === 'visible') continue;
    const rect = ancestor.getBoundingClientRect();
    const start = rect.top + ancestor.clientTop;
    top = Math.max(top, start);
    bottom = Math.min(bottom, start + ancestor.clientHeight);
  }
  return { top, bottom };
};

const visiblePlacement = (
  frame: HTMLIFrameElement,
  target: Document,
  id: string,
  innerViewport: { left: number; top: number; width: number; height: number },
  frameClip: ReturnType<typeof verticalClip>,
): KrBlockPlacement | undefined => {
  const marker = target.querySelector<HTMLElement>(`[data-planner-kr-block="${id}"]`);
  if (
    !marker ||
    !marker.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  )
    return undefined;
  const rect = marker.getBoundingClientRect();
  const { left, top: frameTop, width, height } = innerViewport;
  const x = left + rect.left;
  const y = frameTop + rect.top;
  const right = x + rect.width;
  const bottom = y + rect.height;
  const clip = verticalClip(marker);
  const top = Math.max(y, frameTop + clip.top, frameClip.top);
  const end = Math.min(
    bottom,
    frameTop + clip.bottom,
    frameTop + height,
    frameClip.bottom,
  );
  if (
    !rect.width ||
    end <= top ||
    x < 0 ||
    right > innerWidth ||
    x < left ||
    right > left + width
  )
    return undefined;

  // Native views sit above the stock renderer. Keep them inside the exposed iframe and
  // its list slot, including when a stock dialog or a scrolling ancestor covers it.
  const xInset = Math.min((right - x) / 4, 1);
  const yInset = Math.min((end - top) / 4, 1);
  for (const [px, py] of [
    [x + xInset, top + yInset],
    [right - xInset, top + yInset],
    [x + xInset, end - yInset],
    [right - xInset, end - yInset],
    [(x + right) / 2, (top + end) / 2],
  ]) {
    if (
      document.elementFromPoint(px, py) !== frame ||
      !marker.contains(target.elementFromPoint(px - left, py - frameTop))
    )
      return undefined;
  }

  return { id, x, y: top, width: rect.width, height: end - top, hiddenTop: top - y };
};

interface Slot {
  set(version: number, list: KrBlockList): void;
  close(): void;
}

const slots = new WeakMap<Document, Map<string, Slot>>();

export const replyToAssistantKrBlocks = (
  event: MessageEvent<{ callId: unknown; args?: unknown[] }>,
  isCurrent: () => boolean,
): void => {
  const transport = port();
  if (!transport || !isCurrent()) return;
  const { callId, args } = event.data;
  if (typeof callId !== 'string' || !ID.test(callId) || args?.length !== 2) return;
  const [requestedVersion, value] = args;
  if (
    typeof requestedVersion !== 'number' ||
    !Number.isSafeInteger(requestedVersion) ||
    requestedVersion < 1
  )
    return;
  const targetWindow = event.source as Window | null;
  const frame = targetWindow?.frameElement;
  if (!(frame instanceof HTMLIFrameElement) || !frame.contentDocument) return;
  const target = frame.contentDocument;
  const watchers = slots.get(target) ?? new Map<string, Slot>();
  slots.set(target, watchers);
  const existing = watchers.get(callId);
  const input = value as KrBlockList | null;
  if (input === null) {
    existing?.close();
    return;
  }
  if (existing) {
    existing.set(requestedVersion, input);
    return;
  }
  let layout: KrBlockLayout | undefined;
  let version = requestedVersion;
  let animation = 0;
  let sent = '';
  let lastSent = 0;
  const unwatch = transport.watch(callId, (versionRead, next) => {
    if (!isCurrent() || versionRead !== version) return;
    layout = next;
    target.dispatchEvent(
      new CustomEvent(callId, { detail: structuredClone({ version, layout: next }) }),
    );
  });
  const close = (): void => {
    if (!watchers.delete(callId)) return;
    cancelAnimationFrame(animation);
    unwatch();
    transport.set(callId, version + 1, null);
    if (frame.contentDocument === target)
      targetWindow?.removeEventListener('pagehide', close);
  };
  const measure = (now: number): void => {
    if (!isCurrent() || !frame.isConnected || frame.contentDocument !== target) {
      close();
      return;
    }
    const placements: KrBlockPlacement[] = [];
    if (layout && !document.hidden) {
      const rect = frame.getBoundingClientRect();
      const clip = verticalClip(frame);
      const innerViewport = {
        left: rect.left + frame.clientLeft,
        top: rect.top + frame.clientTop,
        width: frame.clientWidth,
        height: frame.clientHeight,
      };
      for (const { id } of [
        ...layout.rows,
        ...(layout.journal ? [layout.journal] : []),
      ]) {
        if (!ID.test(id)) continue;
        const placement = visiblePlacement(frame, target, id, innerViewport, clip);
        if (placement) placements.push(placement);
        if (placements.length === 16) break;
      }
    }
    const next = JSON.stringify(placements);
    if (next !== sent || now - lastSent >= 250) {
      sent = next;
      lastSent = now;
      transport.place(callId, placements);
    }
    animation = requestAnimationFrame(measure);
  };
  watchers.set(callId, {
    close,
    set: (nextVersion, list) => {
      if (nextVersion <= version) return;
      version = nextVersion;
      layout = undefined;
      transport.set(callId, version, list);
    },
  });
  targetWindow?.addEventListener('pagehide', close, { once: true });
  transport.set(callId, version, input);
  animation = requestAnimationFrame(measure);
};
