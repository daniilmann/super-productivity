import { app, powerMonitor } from 'electron';
import type { BrowserWindow, IpcMainEvent } from 'electron';
import type { AssistantKrDisplay } from '@super-productivity/plugin-api';
import { getIsLocked, getIsQuiting } from '../shared-state';
import { isUuid } from './kr-format';
import { openKrProjectionRead } from './kr-projection-read';
import type { KrProjectionRead } from './kr-projection-read';
import {
  incompleteKrDisplay,
  KR_PROJECTION_UPDATE,
  KR_PROJECTION_WATCH,
} from './kr-projection-protocol';
import type { KrProjectionUpdate } from './kr-projection-protocol';
import type { AssistantPluginPorts } from './plugin-loader';

const CHECK_INTERVAL_MS = 5_000;

export const installKrProjectionWatch = (
  parent: BrowserWindow,
  ports: AssistantPluginPorts,
  stockPage: string,
): void => {
  const contents = parent.webContents;
  let active: { id: string; close(): void } | undefined;

  contents.ipc.on(
    KR_PROJECTION_WATCH,
    (event: IpcMainEvent, watchId: unknown, start: unknown, ...extra: unknown[]) => {
      const frame = event.senderFrame;
      if (
        !frame ||
        event.sender !== contents ||
        !isUuid(watchId) ||
        typeof start !== 'boolean' ||
        extra.length > 0
      )
        return;
      const isStock = (): boolean =>
        !contents.isDestroyed() &&
        !contents.isLoadingMainFrame() &&
        !frame.detached &&
        contents.mainFrame === frame &&
        frame.url.split('#', 1)[0] === stockPage;
      if (!isStock()) return;
      if (!start) {
        if (active?.id === watchId) active.close();
        return;
      }
      active?.close();
      let life: AbortController | undefined;
      let read: KrProjectionRead | undefined;
      let pending = false;
      let sequence = 0;
      let visible = false;
      const isWatching = (): boolean => active?.id === watchId && isStock();
      const publish = (display: AssistantKrDisplay): void => {
        if (!isWatching()) return;
        const update: KrProjectionUpdate = { watchId, sequence: ++sequence, display };
        try {
          frame.send(KR_PROJECTION_UPDATE, update);
          visible = display.revision !== null;
        } catch {
          close();
        }
      };
      const revoke = (): void => {
        const previous = life;
        life = undefined;
        read = undefined;
        const wasVisible = visible;
        visible = false;
        if (wasVisible) publish(incompleteKrDisplay);
        previous?.abort();
      };
      const tick = async (): Promise<void> => {
        if (!isWatching()) {
          close();
          return;
        }
        ports.ownerProfile?.refresh();
        if (read) {
          if (!(await read.check())) revoke();
          return;
        }
        if (getIsLocked() || getIsQuiting()) return;
        const next = new AbortController();
        life = next;
        const candidate = await openKrProjectionRead(
          parent,
          frame,
          ports,
          next.signal,
          revoke,
        );
        const display = await candidate?.read();
        if (life !== next) return;
        if (display?.revision && isWatching() && !getIsLocked() && !getIsQuiting()) {
          read = candidate;
          publish(display);
        } else {
          revoke();
        }
      };
      const run = (): void => {
        if (pending) return;
        pending = true;
        void tick()
          .catch(revoke)
          .finally(() => {
            pending = false;
          });
      };
      const onNavigation = ({
        isMainFrame,
        isSameDocument,
      }: Electron.WebContentsDidStartNavigationEventParams): void => {
        if (isMainFrame && !isSameDocument) close();
      };
      const close = (): void => {
        if (active?.close !== close) return;
        active = undefined;
        revoke();
        clearInterval(timer);
        unsubscribe();
        if (!contents.isDestroyed()) {
          contents.off('did-start-navigation', onNavigation);
          contents.off('render-process-gone', close);
        }
        parent.off('closed', close);
        app.off('before-quit', close);
        powerMonitor.off('lock-screen', revoke);
        powerMonitor.off('suspend', revoke);
      };
      const timer = setInterval(run, CHECK_INTERVAL_MS);
      const unsubscribe = ports.profile.onScopeChanged(revoke);
      active = { id: watchId, close };
      contents.on('did-start-navigation', onNavigation);
      contents.on('render-process-gone', close);
      parent.once('closed', close);
      app.on('before-quit', close);
      powerMonitor.on('lock-screen', revoke);
      powerMonitor.on('suspend', revoke);
      publish(incompleteKrDisplay);
      run();
    },
  );
};
