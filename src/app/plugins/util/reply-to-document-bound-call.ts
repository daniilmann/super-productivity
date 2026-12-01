import { PluginIframeMessageType } from '@super-productivity/plugin-api';
import type { PluginBridgeService } from '../plugin-bridge.service';
import { getAssistantPluginOpener } from './request-assistant.util';

type SaveStatePort = Pick<
  ReturnType<PluginBridgeService['createBoundMethods']>,
  'getSyncedDataSaveState'
>;
type DocumentBoundMethod = 'getSyncedDataSaveState' | 'openAssistant';

export const replyToDocumentBoundCall = async (
  event: MessageEvent<{
    method: DocumentBoundMethod;
    args?: unknown[];
    callId: number | string;
  }>,
  port: SaveStatePort,
  isCurrent: () => boolean,
): Promise<void> => {
  if (!isCurrent()) return;
  const { callId, method, args = [] } = event.data;
  const argument = args[0];

  const respond = (result: unknown): void => {
    if (!isCurrent()) return;
    (event.source as Window | null)?.postMessage(
      { type: PluginIframeMessageType.API_RESPONSE, callId, result },
      '*',
    );
  };
  if (method === 'getSyncedDataSaveState') {
    await port.getSyncedDataSaveState(argument, respond);
  } else {
    respond(
      argument === undefined || typeof argument === 'string'
        ? ((await getAssistantPluginOpener()?.(argument)) ?? false)
        : false,
    );
  }
};
