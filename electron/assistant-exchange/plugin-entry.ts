import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import { assistantExchange } from './host';
import type { AssistantDialogueRuntime } from './dialogue-api';
import { createMacAssistantRuntime, createMacKrAttestation } from './mac-keychain';
import { verifyAssistantPluginArchive } from './plugin-archive';
import {
  installAssistantPluginEntry,
  registerAssistantPluginScheme,
} from './plugin-loader';
import type { AssistantPluginPorts, AssistantProfilePort } from './plugin-loader';

export const createPackagedAssistantPluginEntry = (
  profile?: AssistantProfilePort,
  transport?: Pick<AssistantDialogueRuntime, 'getRecipient' | 'post'>,
): ((parent: BrowserWindow) => void) => {
  let ports: AssistantPluginPorts | undefined;
  if (profile) {
    registerAssistantPluginScheme();
    const runtime = transport && createMacAssistantRuntime(transport);
    ports = {
      profile,
      readArchive: () => readFile(join(__dirname, 'plugin-archive.zip')),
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
    installAssistantPluginEntry(parent, ports);
  };
};
