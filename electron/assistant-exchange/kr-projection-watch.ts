import { app, powerMonitor } from 'electron';
import type { BrowserWindow, IpcMainEvent, WebFrameMain } from 'electron';
import { getIsLocked, getIsQuiting } from '../shared-state';
import { createKrBlockViews, MAX_VIEWS } from './kr-block-views';
import { layoutKrBlocks, parseKrBlockList } from './kr-block-layout';
import type { KrBlockContent } from './kr-block-layout';
import type { AssistantKrDisplay } from './kr-display-result';
import { isRecord, isUuid } from './kr-format';
import { openKrProjectionRead } from './kr-projection-read';
import type { KrProjectionRead } from './kr-projection-read';
import {
  KR_BLOCK_LAYOUT,
  KR_BLOCK_PLACE,
  KR_BLOCK_REQUEST,
} from './kr-projection-protocol';
import type {
  KrBlockLayout,
  KrBlockList,
  KrBlockPlacement,
} from './kr-projection-protocol';
import type { AssistantPluginPorts } from './plugin-loader';

const CHECK_INTERVAL_MS = 5_000;
const CHECK_LEASE_MS = 10_000;

interface Slot {
  list: KrBlockList;
  version: number;
  anchors: ReadonlyMap<string, string>;
  blocks: ReadonlyMap<string, KrBlockContent>;
  placements: readonly KrBlockPlacement[];
  lastPlacement: number;
  lastLayout?: string;
}

interface Journal {
  proposalId: string;
  isCurrent(): boolean;
  onClose(): void;
  content: KrBlockContent;
}

const placeBlocks = (raw: unknown, slot: Slot): KrBlockPlacement[] => {
  if (!Array.isArray(raw)) return [];
  const placements = new Map<string, KrBlockPlacement>();
  for (const candidate of (raw as unknown[]).slice(0, MAX_VIEWS)) {
    if (!isRecord(candidate)) continue;
    const { id, x, y, width, height, hiddenTop } = candidate;
    if (
      typeof id === 'string' &&
      slot.blocks.has(id) &&
      typeof x === 'number' &&
      Number.isFinite(x) &&
      x >= 0 &&
      typeof y === 'number' &&
      Number.isFinite(y) &&
      y >= 0 &&
      typeof width === 'number' &&
      Number.isFinite(width) &&
      width > 0 &&
      typeof height === 'number' &&
      Number.isFinite(height) &&
      height > 0 &&
      typeof hiddenTop === 'number' &&
      Number.isFinite(hiddenTop) &&
      hiddenTop >= 0
    )
      placements.set(id, { id, x, y, width, height, hiddenTop });
  }
  return [...placements.values()];
};

export type OpenKrJournal = (
  proposalId: string,
  isCurrent: () => boolean,
  onClose: () => void,
) => boolean;

export const installKrProjectionWatch = (
  parent: BrowserWindow,
  ports: AssistantPluginPorts,
  stockPage: string,
): OpenKrJournal => {
  const contents = parent.webContents;
  let frame: WebFrameMain | undefined;
  let lifetime: AbortController | undefined;
  let reader: KrProjectionRead | undefined;
  let snapshot: AssistantKrDisplay | undefined;
  let reading = false;
  let nextCheck = 0;
  let checkedThrough = 0;
  let state: KrBlockLayout['state'] = 'checking';
  let journal: Journal | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  let unwatchArchive: (() => void) | undefined;
  const slots = new Map<string, Slot>();

  const stockIsCurrent = (): boolean =>
    !!frame &&
    !contents.isDestroyed() &&
    !contents.isLoadingMainFrame() &&
    !frame.detached &&
    contents.mainFrame === frame &&
    frame.url.split('#', 1)[0] === stockPage;
  const eligible = (): boolean => stockIsCurrent() && !getIsLocked() && !getIsQuiting();
  const canDisplay = (): boolean =>
    eligible() &&
    !!snapshot &&
    !!reader?.isCurrent() &&
    performance.now() < checkedThrough;
  const publishLayout = (id: string, slot: Slot): void => {
    const { layout, blocks, anchors } = layoutKrBlocks(
      slot.list,
      snapshot,
      state,
      slot.anchors,
    );
    slot.blocks = blocks;
    slot.anchors = anchors;
    const serialized = JSON.stringify(layout);
    if (slot.lastLayout !== serialized && stockIsCurrent()) {
      try {
        frame?.send(KR_BLOCK_LAYOUT, id, slot.version, layout);
        slot.lastLayout = serialized;
      } catch {
        // A closing stock renderer will lose its placement lease.
      }
    }
  };
  const setJournalContent = (): void => {
    if (journal) {
      journal.content = {
        kind: 'journal',
        overlay: true,
        rows:
          snapshot?.history.filter(
            ({ proposalId }) => proposalId === journal?.proposalId,
          ) ?? [],
      };
    }
  };
  const dismiss = (): void => {
    const prior = journal;
    journal = undefined;
    pool.closeJournal();
    prior?.onClose();
  };
  const pool = createKrBlockViews(
    parent,
    canDisplay,
    () => journal?.isCurrent() === true && (snapshot ? canDisplay() : eligible()),
    dismiss,
  );
  const revoke = (closeJournal: boolean): void => {
    const previous = lifetime;
    const hadSnapshot = !!snapshot;
    lifetime = undefined;
    reader = undefined;
    reading = false;
    snapshot = undefined;
    checkedThrough = 0;
    state = 'incomplete';
    if (closeJournal || hadSnapshot) pool.close();
    previous?.abort();
    if (closeJournal) dismiss();
    else if (hadSnapshot) setJournalContent();
    for (const [id, slot] of slots) publishLayout(id, slot);
  };
  const trustChanged = (): void => {
    revoke(true);
  };
  const stop = (): void => {
    slots.clear();
    frame = undefined;
    trustChanged();
    clearInterval(timer);
    timer = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    unwatchArchive?.();
    unwatchArchive = undefined;
  };
  const render = (): void => {
    if (!eligible()) return;
    if (snapshot && !canDisplay()) {
      trustChanged();
      return;
    }
    if (journal && !journal.isCurrent()) dismiss();
    pool.render(slots.values(), !!snapshot, journal?.content);
  };
  const refresh = async (abort: AbortController, stock: WebFrameMain): Promise<void> => {
    if (reader) {
      const accepted = await reader.check();
      if (lifetime !== abort) return;
      if (!accepted || !reader.isCurrent() || !eligible()) {
        trustChanged();
        return;
      }
    } else {
      const next = await openKrProjectionRead(parent, stock, ports, abort.signal, () => {
        if (lifetime === abort) trustChanged();
      });
      const result = await next?.read();
      if (lifetime !== abort) return;
      if (!result?.revision || !next?.isCurrent() || !eligible()) {
        revoke(false);
        return;
      }
      reader = next;
      snapshot = result;
      state = 'ready';
      checkedThrough = performance.now() + CHECK_LEASE_MS;
      for (const [id, slot] of slots) publishLayout(id, slot);
      setJournalContent();
    }
    checkedThrough = performance.now() + CHECK_LEASE_MS;
    render();
  };
  const tick = (): void => {
    if (!stockIsCurrent() || (!slots.size && !journal)) {
      stop();
      return;
    }
    if (!eligible()) {
      trustChanged();
      return;
    }
    try {
      render();
      const now = performance.now();
      if (reading || now < nextCheck || !frame) return;
      nextCheck = now + CHECK_INTERVAL_MS;
      ports.ownerProfile?.refresh();
      if (!eligible()) return;
      const abort = lifetime ?? new AbortController();
      lifetime = abort;
      reading = true;
      void refresh(abort, frame)
        .catch(() => {
          if (lifetime === abort) revoke(!!snapshot);
        })
        .finally(() => {
          if (lifetime === abort) reading = false;
        });
    } catch {
      trustChanged();
    }
  };

  const start = (nextFrame: WebFrameMain): void => {
    if (frame === nextFrame) return;
    stop();
    frame = nextFrame;
    state = 'checking';
    nextCheck = 0;
    unsubscribe = ports.profile.onScopeChanged(trustChanged);
    unwatchArchive = ports.archive?.onChanged?.(trustChanged);
    timer = setInterval(tick, 100);
  };
  const stockSender = (event: IpcMainEvent): WebFrameMain | undefined => {
    const sender = event.senderFrame;
    return sender &&
      event.sender === contents &&
      !contents.isDestroyed() &&
      !contents.isLoadingMainFrame() &&
      !sender.detached &&
      sender === contents.mainFrame &&
      sender.url.split('#', 1)[0] === stockPage
      ? sender
      : undefined;
  };
  contents.ipc.on(
    KR_BLOCK_REQUEST,
    (event, id: unknown, version: unknown, value: unknown, ...extra: unknown[]) => {
      const sender = stockSender(event);
      if (
        !sender ||
        !isUuid(id) ||
        typeof version !== 'number' ||
        !Number.isSafeInteger(version) ||
        version < 1 ||
        extra.length
      )
        return;
      try {
        const prior = slots.get(id);
        if (prior && version <= prior.version) return;
        if (value === null) {
          slots.delete(id);
          tick();
          return;
        }
        const list = parseKrBlockList(value);
        if (!list) return;
        start(sender);
        if (!prior && slots.size >= 256) return;
        if (prior && prior.list.krKey === list.krKey && prior.list.kind === list.kind) {
          prior.list = list;
          prior.version = version;
          prior.lastLayout = undefined;
          prior.placements = [];
          publishLayout(id, prior);
        } else {
          const slot = {
            list,
            version,
            anchors: new Map(),
            blocks: new Map(),
            placements: [],
            lastPlacement: 0,
          };
          slots.set(id, slot);
          publishLayout(id, slot);
        }
        tick();
      } catch {
        stop();
      }
    },
  );
  contents.ipc.on(
    KR_BLOCK_PLACE,
    (event, id: unknown, value: unknown, ...extra: unknown[]) => {
      const sender = stockSender(event);
      if (!sender || sender !== frame || !isUuid(id) || extra.length) return;
      const slot = slots.get(id);
      if (!slot) return;
      slot.placements = placeBlocks(value, slot);
      slot.lastPlacement = performance.now();
      try {
        render();
      } catch {
        trustChanged();
      }
    },
  );
  contents.on('did-start-navigation', ({ isMainFrame }) => {
    if (isMainFrame) stop();
  });
  contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
    if (isMainFrame) stop();
  });
  contents.on('render-process-gone', stop);
  const onClosed = (): void => {
    stop();
    app.off('before-quit', stop);
    powerMonitor.off('lock-screen', trustChanged);
    powerMonitor.off('suspend', trustChanged);
  };
  parent.once('closed', onClosed);
  app.on('before-quit', stop);
  powerMonitor.on('lock-screen', trustChanged);
  powerMonitor.on('suspend', trustChanged);

  return (proposalId, isCurrent, onClose) => {
    if (
      !isCurrent() ||
      contents.isDestroyed() ||
      contents.isLoadingMainFrame() ||
      contents.mainFrame.url.split('#', 1)[0] !== stockPage ||
      getIsLocked() ||
      getIsQuiting()
    )
      return false;
    start(contents.mainFrame);
    dismiss();
    journal = {
      proposalId,
      isCurrent,
      onClose,
      content: { kind: 'journal', overlay: true, rows: [] },
    };
    setJournalContent();
    tick();
    return !!journal;
  };
};
