import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app } from 'electron';
import type { BrowserWindow } from 'electron';
import { getCanonicalPath } from '../journal-profile';
import { assistantExchange } from './host';
import type { AssistantDialogueRuntime } from './dialogue-api';
import { createChatGptRuntime } from './chatgpt-runtime';
import {
  createMacAssistantRuntime,
  createMacKrAttestation,
  createMacKrProfilePresence,
} from './mac-keychain';
import { installKrCapture } from './kr-capture-main';
import { createKrCaptureStore, KR_CAPTURE_DIRECTORY } from './kr-capture-store';
import { createKrOwnerProfile } from './kr-profile';
import type { KrProfilePresencePort } from './kr-profile';
import { verifyAssistantPluginArchive } from './plugin-archive';
import { createAssistantPluginArchiveStore } from './plugin-archive-store';
import {
  installAssistantPluginEntry,
  registerAssistantPluginScheme,
} from './plugin-loader';
import type { AssistantPluginPorts, AssistantProfilePort } from './plugin-loader';

export const createPackagedAssistantPluginEntry = (
  profile?: AssistantProfilePort,
  transport?: Pick<AssistantDialogueRuntime, 'getRecipient' | 'post'>,
  ownerPresence?: KrProfilePresencePort,
  stockUserData = getCanonicalPath(app.getPath('userData'), true),
): ((parent: BrowserWindow) => void) => {
  const userData = app.getPath('userData');
  const presence = profile ? undefined : (ownerPresence ?? createMacKrProfilePresence());
  const ownerProfile = presence && createKrOwnerProfile(presence);
  const source = profile ?? ownerProfile;
  let ports: AssistantPluginPorts | undefined;
  const capture = createKrCaptureStore(join(userData, KR_CAPTURE_DIRECTORY));
  if (source) {
    registerAssistantPluginScheme();
    const runtime = transport
      ? createMacAssistantRuntime(transport)
      : process.platform === 'darwin' && app.isPackaged
        ? createChatGptRuntime(userData)
        : undefined;
    const archive = createAssistantPluginArchiveStore(userData);
    ports = {
      profile: source,
      ownerProfile,
      stockPage:
        ownerProfile && !ownerPresence
          ? pathToFileURL(join(__dirname, '../../.tmp/angular-dist/browser/index.html'))
              .href
          : undefined,
      archive,
      readArchive: () => archive.read(),
      verifyArchive: verifyAssistantPluginArchive,
      exchange: assistantExchange,
      kr: runtime && {
        runtime,
        attestation: ({ line, signerId, publicKeySpki }) =>
          createMacKrAttestation(line, signerId, publicKeySpki),
      },
    };
  }
  return (parent) => {
    const admitted =
      ownerProfile &&
      (!stockUserData || getCanonicalPath(app.getPath('userData')) !== stockUserData)
        ? undefined
        : ports;
    installAssistantPluginEntry(parent, admitted);
    if (admitted?.stockPage && ownerProfile)
      installKrCapture(parent, admitted.stockPage, ownerProfile, capture, () => {
        ownerProfile.refresh();
      });
  };
};

export const createStockPackagedAssistantPluginEntry = (
  stockUserData: string | null,
): ((parent: BrowserWindow) => void) =>
  createPackagedAssistantPluginEntry(undefined, undefined, undefined, stockUserData);
