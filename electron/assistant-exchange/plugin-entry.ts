import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import { assistantExchange } from './host';
import { verifyAssistantPluginArchive } from './plugin-archive';
import {
  installAssistantPluginEntry,
  registerAssistantPluginScheme,
} from './plugin-loader';
import type { AssistantPluginPorts, AssistantProfilePort } from './plugin-loader';

export const createPackagedAssistantPluginEntry = (
  profile?: AssistantProfilePort,
): ((parent: BrowserWindow) => void) => {
  let ports: AssistantPluginPorts | undefined;
  if (profile) {
    registerAssistantPluginScheme();
    ports = {
      profile,
      readArchive: () => readFile(join(__dirname, 'plugin-archive.zip')),
      verifyArchive: verifyAssistantPluginArchive,
      exchange: assistantExchange,
    };
  }
  return (parent) => {
    installAssistantPluginEntry(parent, ports);
  };
};
