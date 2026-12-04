import type { PluginIframeConfig } from './plugin-iframe.util';
import { renderDocumentBootstrap } from '../weekly-task-document';
import {
  journalIframeConnectionScript,
  journalIframeMethodsScript,
} from './journal-iframe-bridge';

export const renderPluginDocumentBootstrap = (config: PluginIframeConfig): string => `
  ${renderDocumentBootstrap(config)}
  const bridgeToken = ${JSON.stringify(config.bridgeToken)};
  const bridgeGeneration = ${JSON.stringify(config.bridgeGeneration)};
  ${config.journal ? journalIframeConnectionScript() : ''}
  const forkIframeApi = {
    ...weeklyIframeApi,
    ${config.journal ? journalIframeMethodsScript() : ''}
  };
`;
