import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { session, WebContentsView } from 'electron';
import type { BrowserWindow, Rectangle, WebFrameMain, WebPreferences } from 'electron';
import { assertSecureWebPreferences } from '../web-preferences-guard';
import { krJournalHeight } from './kr-block-layout';
import type { KrBlockContent } from './kr-block-layout';
import { isRecord } from './kr-format';
import { ASSISTANT_PLUGIN_SCHEME } from './plugin-document';

type Content = {
  kind: KrBlockContent['kind'];
  overlay: boolean;
  height?: number;
  rows: readonly { value: string; detail: string }[];
};

const labels = {
  offered: 'Предложено',
  deferred: 'Отложено',
  rejected: 'Отклонено',
  applied: 'Применено',
  saved: 'Сохранено',
  deleted: 'Удалено',
  incomplete: 'Не проверено',
};
const date = new Intl.DateTimeFormat('ru', { dateStyle: 'short', timeStyle: 'short' });
const project = (block: KrBlockContent): Content => {
  if (block.kind === 'rows') {
    return {
      kind: block.kind,
      overlay: false,
      rows: block.rows.map(({ value, confirmation, at }) => ({
        value,
        detail: block.timed
          ? `${labels[confirmation]} · ${date.format(at)}`
          : labels[confirmation],
      })),
    };
  }
  return {
    kind: block.kind,
    overlay: block.overlay,
    ...(!block.overlay && { height: krJournalHeight(block.rows.length) }),
    rows: block.rows.map(({ offered, decision, status }) => {
      const proposed = `Предложено: ${String(offered.value)}`;
      const decisionLabel =
        status === 'applied' || status === 'saved' ? 'Внесено' : 'Утверждено';
      return {
        value:
          decision?.status === 'approved'
            ? `${proposed} · ${decisionLabel}: ${decision.approvedValue}`
            : proposed,
        detail: [
          labels[status],
          date.format(offered.at),
          offered.krRef,
          `${offered.agent.providerId} / ${offered.agent.model}`,
          `${String(offered.quoteRef.start)}–${String(offered.quoteRef.end)}`,
        ].join(' · '),
      };
    }),
  };
};

const ORIGIN = `${ASSISTANT_PLUGIN_SCHEME}://kr-display`;
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
const files = [
  ['index.html', 'text/html; charset=utf-8'],
  ['kr-block-renderer.js', 'text/javascript; charset=utf-8'],
  ['kr-block.css', 'text/css; charset=utf-8'],
] as const;
type Asset = { bytes: Uint8Array<ArrayBuffer>; contentType: string };
type Route = { contentsId: number; asset: Asset };
const routes = new Map<string, Route>();
let displaySession: Electron.Session | undefined;

const getDisplaySession = (): Electron.Session => {
  if (displaySession) return displaySession;
  const local = session.fromPartition('planner-telos-kr-display', { cache: false });
  local.setPermissionCheckHandler(() => false);
  local.setPermissionRequestHandler((_contents, _permission, respond) => {
    respond(false);
  });
  local.on('will-download', (event) => {
    event.preventDefault();
  });
  local.webRequest.onBeforeRequest(({ url, resourceType, webContentsId }, respond) => {
    const route = routes.get(url);
    respond({
      cancel:
        !route ||
        (webContentsId !== undefined && webContentsId !== route.contentsId) ||
        (resourceType === 'mainFrame' && !url.endsWith('/index.html')),
    });
  });
  local.protocol.handle(ASSISTANT_PLUGIN_SCHEME, (request) => {
    const asset = routes.get(request.url)?.asset;
    return asset && request.method === 'GET'
      ? new Response(asset.bytes, {
          headers: [
            ['Content-Type', asset.contentType],
            ['Content-Security-Policy', CSP],
            ['Cache-Control', 'no-store'],
            ['X-Content-Type-Options', 'nosniff'],
          ],
        })
      : new Response(null, { status: 404 });
  });
  displaySession = local;
  return local;
};

export interface KrBlockView {
  render(content: KrBlockContent, bounds: Rectangle, offset: number, zoom: number): void;
  hide(): void;
  close(): void;
}

export const createKrBlockView = (
  parent: BrowserWindow,
  isAllowed: () => boolean,
  onDismiss: () => void,
): KrBlockView => {
  const local = getDisplaySession();
  const base = `${ORIGIN}/${randomUUID()}/`;
  const page = base + 'index.html';
  const pages = files.map(([name, contentType]) => ({
    url: base + name,
    asset: {
      bytes: new Uint8Array(
        readFileSync(join(__dirname, name === 'index.html' ? 'kr-block.html' : name)),
      ),
      contentType,
    },
  }));
  const webPreferences: WebPreferences = {
    session: local,
    preload: join(__dirname, 'kr-block-preload.js'),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webSecurity: true,
    webviewTag: false,
    disableDialogs: true,
    devTools: false,
    spellcheck: false,
    backgroundThrottling: false,
  };
  assertSecureWebPreferences(webPreferences, 'assistant-kr-display');
  const view = new WebContentsView({ webPreferences });
  const contents = view.webContents;
  view.setVisible(false);
  parent.contentView.addChildView(view);
  for (const { url, asset } of pages) routes.set(url, { contentsId: contents.id, asset });
  let frame: WebFrameMain | undefined;
  let loaded = false;
  let starting = true;
  let closed = false;
  let zoomFactor = 1;
  let displayed: { content: KrBlockContent; ticket: string; offset: number } | undefined;
  let drawAckTimeout: ReturnType<typeof setTimeout> | undefined;
  let previousBounds: Rectangle | undefined;

  const hide = (): void => {
    if (closed) return;
    displayed = undefined;
    clearTimeout(drawAckTimeout);
    view.setVisible(false);
  };
  const close = (): void => {
    if (closed) return;
    hide();
    closed = true;
    frame = undefined;
    for (const { url } of pages) routes.delete(url);
    if (!parent.isDestroyed()) parent.contentView.removeChildView(view);
    if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
  };
  const fail = (): void => {
    const overlay = displayed?.content.kind === 'journal' && displayed.content.overlay;
    close();
    if (overlay) onDismiss();
  };
  const live = (): boolean =>
    !!frame &&
    !closed &&
    !contents.isDestroyed() &&
    !frame.detached &&
    contents.mainFrame === frame &&
    contents.session === local &&
    frame.url === page &&
    isAllowed();
  const draw = (): void => {
    if (loaded && live() && displayed) {
      frame?.send(
        'assistant-kr-view:draw',
        displayed.ticket,
        project(displayed.content),
        displayed.offset,
      );
    }
  };
  const blockNavigation = (event: Electron.Event): void => {
    event.preventDefault();
    fail();
  };
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', blockNavigation);
  contents.on('will-frame-navigate', blockNavigation);
  contents.on('will-redirect', blockNavigation);
  contents.on('did-start-navigation', ({ url, isMainFrame, isSameDocument }) => {
    if (!starting || !isMainFrame || isSameDocument || url !== page) fail();
    starting = false;
  });
  contents.on('did-frame-navigate', (_event, url, _code, _status, isMainFrame) => {
    if (!closed && !starting && !frame && isMainFrame && url === page)
      frame = contents.mainFrame;
    else fail();
  });
  contents.on('did-navigate-in-page', fail);
  contents.on('render-process-gone', fail);
  contents.once('destroyed', fail);

  contents.ipc.on(
    'assistant-kr-view:action',
    (event, ticket: unknown, action: unknown) => {
      if (
        !live() ||
        event.sender !== contents ||
        event.senderFrame !== frame ||
        !displayed ||
        ticket !== displayed.ticket
      )
        return;
      if (action === 'draw-applied') {
        clearTimeout(drawAckTimeout);
        view.setVisible(true);
        if (displayed.content.kind === 'journal' && displayed.content.overlay)
          contents.focus();
      } else if (
        action === 'dismiss' &&
        displayed.content.kind === 'journal' &&
        displayed.content.overlay
      )
        onDismiss();
      else if (
        isRecord(action) &&
        action.kind === 'wheel' &&
        !(displayed.content.kind === 'journal' && displayed.content.overlay)
      ) {
        const { x, y, deltaX, deltaY } = action;
        if (
          [x, y, deltaX, deltaY].every(
            (value) => typeof value === 'number' && Number.isFinite(value),
          ) &&
          typeof x === 'number' &&
          typeof y === 'number' &&
          typeof deltaX === 'number' &&
          typeof deltaY === 'number' &&
          !parent.isDestroyed()
        ) {
          const bounds = view.getBounds();
          parent.webContents.sendInputEvent({
            type: 'mouseWheel',
            x: bounds.x + Math.round(x * zoomFactor),
            y: bounds.y + Math.round(y * zoomFactor),
            deltaX,
            deltaY,
            canScroll: true,
          });
        }
      }
    },
  );
  void contents
    .loadURL(page)
    .then(() => {
      loaded = true;
      draw();
    })
    .catch(fail);

  return {
    render: (content, bounds, offset, zoom) => {
      if (closed || !isAllowed()) return;
      if (
        !previousBounds ||
        bounds.x !== previousBounds.x ||
        bounds.y !== previousBounds.y ||
        bounds.width !== previousBounds.width ||
        bounds.height !== previousBounds.height
      ) {
        view.setBounds(bounds);
        previousBounds = bounds;
      }
      if (zoom !== zoomFactor) {
        zoomFactor = zoom;
        contents.setZoomFactor(zoom);
      }
      if (content !== displayed?.content) {
        view.setVisible(false);
        displayed = { content, ticket: randomUUID(), offset };
        clearTimeout(drawAckTimeout);
        drawAckTimeout = setTimeout(fail, 3_000);
        draw();
      } else if (displayed.offset !== offset) {
        displayed.offset = offset;
        if (loaded && live())
          frame?.send('assistant-kr-view:offset', displayed.ticket, offset);
      }
    },
    hide,
    close,
  };
};
