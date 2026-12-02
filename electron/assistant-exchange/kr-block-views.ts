import type { BrowserWindow, Rectangle } from 'electron';
import { createKrBlockView } from './kr-block-document';
import type { KrBlockView } from './kr-block-document';
import type { KrBlockContent } from './kr-block-layout';
import type { KrBlockPlacement } from './kr-projection-protocol';

const PLACEMENT_LEASE_MS = 750;
export const MAX_VIEWS = 12;

interface PlacedSlot {
  blocks: ReadonlyMap<string, KrBlockContent>;
  placements: readonly KrBlockPlacement[];
  lastPlacement: number;
}

const insideParent = (
  placement: KrBlockPlacement,
  zoom: number,
  size: Rectangle,
): Rectangle | undefined => {
  const x = Math.ceil(placement.x * zoom);
  const y = Math.ceil(placement.y * zoom);
  const right = Math.min(size.width, Math.floor((placement.x + placement.width) * zoom));
  const bottom = Math.min(
    size.height,
    Math.floor((placement.y + placement.height) * zoom),
  );
  if (right <= x || bottom <= y) return undefined;
  return { x, y, width: right - x, height: bottom - y };
};

export const createKrBlockViews = (
  parent: BrowserWindow,
  listAllowed: () => boolean,
  journalAllowed: () => boolean,
  dismiss: () => void,
): {
  render: (slots: Iterable<PlacedSlot>, ready: boolean, journal?: KrBlockContent) => void;
  closeJournal: () => void;
  close: () => void;
} => {
  const views = new Map<string, KrBlockView>();
  const spare = new Set<KrBlockView>();
  let idleSince = 0;
  const closeJournal = (): void => {
    views.get('journal')?.close();
    views.delete('journal');
  };
  const close = (): void => {
    for (const view of [...views.values(), ...spare]) view.close();
    views.clear();
    spare.clear();
  };
  const render = (
    slots: Iterable<PlacedSlot>,
    ready: boolean,
    journal?: KrBlockContent,
  ): void => {
    const contents = parent.webContents;
    const zoom = contents.getZoomFactor();
    const size = parent.getContentBounds();
    const now = performance.now();
    const wanted = new Map<
      string,
      { block: KrBlockContent; bounds: Rectangle; offset: number }
    >();
    if (journal) {
      const width = Math.min(640, size.width);
      const height = Math.min(440, size.height);
      if (width > 0 && height > 0) {
        wanted.set('journal', {
          block: journal,
          bounds: {
            x: Math.floor((size.width - width) / 2),
            y: Math.floor((size.height - height) / 2),
            width,
            height,
          },
          offset: 0,
        });
      }
    } else if (ready) {
      for (const slot of slots) {
        if (now - slot.lastPlacement >= PLACEMENT_LEASE_MS) continue;
        for (const placement of slot.placements) {
          if (wanted.size === MAX_VIEWS) break;
          const block = slot.blocks.get(placement.id);
          const bounds = insideParent(placement, zoom, size);
          if (block && bounds)
            wanted.set(placement.id, { block, bounds, offset: placement.hiddenTop });
        }
      }
    }
    for (const [id, view] of views) {
      if (wanted.has(id)) continue;
      view.hide();
      views.delete(id);
      // The C1 journal is higher in the view stack than inline list blocks.
      if (id === 'journal') view.close();
      else {
        if (!spare.size) idleSince = now;
        spare.add(view);
      }
    }
    for (const [id, { block, bounds, offset }] of wanted) {
      let view = views.get(id);
      if (!view) {
        const reusable = id === 'journal' ? undefined : spare.values().next().value;
        view =
          reusable ??
          createKrBlockView(
            parent,
            id === 'journal' ? journalAllowed : listAllowed,
            dismiss,
          );
        if (reusable) spare.delete(reusable);
        views.set(id, view);
      }
      view.render(block, bounds, offset, zoom);
    }
    if (now - idleSince >= 1_000 || views.size + spare.size > MAX_VIEWS) {
      for (const view of spare) view.close();
      spare.clear();
    }
  };
  return { render, closeJournal, close };
};
