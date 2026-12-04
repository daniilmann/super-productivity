import type { WebContents, WebContentsDidStartNavigationEventParams } from 'electron';
import { getIsLocked, getIsQuiting } from '../shared-state';
import { OFFER_ASSISTANT_ARCHIVE } from './plugin-archive-store';
import type { AssistantPluginArchiveStore } from './plugin-archive-store';

export const installAssistantArchiveOffer = (
  contents: WebContents,
  stockPage: string,
  archive: AssistantPluginArchiveStore,
): void => {
  let documentGeneration = 0;
  contents.on(
    'did-start-navigation',
    ({ isMainFrame, isSameDocument }: WebContentsDidStartNavigationEventParams) => {
      if (isMainFrame && !isSameDocument) documentGeneration++;
    },
  );
  contents.ipc.handle(
    OFFER_ASSISTANT_ARCHIVE,
    async (event, candidate: unknown, ...extra: unknown[]): Promise<void> => {
      const frame = event.senderFrame;
      if (!frame || event.sender !== contents || extra.length) return;
      const offeredFrom = documentGeneration;
      const current = (): boolean =>
        offeredFrom === documentGeneration &&
        !getIsLocked() &&
        !getIsQuiting() &&
        !contents.isDestroyed() &&
        !contents.isLoadingMainFrame() &&
        !frame.detached &&
        contents.mainFrame === frame &&
        frame.url.split('#', 1)[0] === stockPage;
      if (!current()) return;
      await archive.offer(candidate, current);
    },
  );
};
