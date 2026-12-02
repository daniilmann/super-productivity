import { PluginIframeMessageType } from '@super-productivity/plugin-api';
import type { PluginBridgeService } from '../plugin-bridge.service';
import {
  assistantKrWatchScript,
  replyToAssistantKrWatch,
} from './watch-assistant-kr-projection';
import { getAssistantPluginOpener } from './request-assistant.util';

type SaveStatePort = Pick<
  ReturnType<PluginBridgeService['createBoundMethods']>,
  'getSyncedDataSaveState'
>;
type DocumentBoundMethod =
  | 'getSyncedDataSaveState'
  | 'openAssistant'
  | 'watchAssistantKrProjection';

const replyToDocumentBoundCall = async (
  event: MessageEvent<{
    method: DocumentBoundMethod;
    args?: unknown[];
    callId: number | string;
  }>,
  config: { pluginId: string; boundMethods?: SaveStatePort },
  isCurrent: () => boolean,
): Promise<void> => {
  if (!isCurrent()) return;
  const { callId, method, args = [] } = event.data;
  if (method === 'watchAssistantKrProjection') {
    if (config.pluginId === 'sp-telos') replyToAssistantKrWatch(event, isCurrent);
    return;
  }
  const argument = args[0];

  const respond = (result: unknown): void => {
    if (!isCurrent()) return;
    (event.source as Window | null)?.postMessage(
      { type: PluginIframeMessageType.API_RESPONSE, callId, result },
      '*',
    );
  };
  if (method === 'getSyncedDataSaveState') {
    await config.boundMethods?.getSyncedDataSaveState(argument, respond);
  } else {
    respond(
      argument === undefined || typeof argument === 'string'
        ? ((await getAssistantPluginOpener()?.(argument)) ?? false)
        : false,
    );
  }
};

export const documentBoundPluginCall = {
  reply: replyToDocumentBoundCall,
  matches: (method: unknown): method is DocumentBoundMethod => {
    return (
      method === 'getSyncedDataSaveState' ||
      method === 'openAssistant' ||
      method === 'watchAssistantKrProjection'
    );
  },
  script: (pluginId: string): string => {
    const opener = getAssistantPluginOpener()
      ? "(krRef) => callApi('openAssistant', [krRef])"
      : 'undefined';
    return `openAssistant: ${opener}, ${assistantKrWatchScript(pluginId)}`;
  },
};
