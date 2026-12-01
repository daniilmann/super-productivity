import { contextBridge, ipcRenderer } from 'electron';
import type { AssistantC1Api } from './surface-api';

const api: AssistantC1Api = {
  dialogue: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'dialogue') as ReturnType<
      AssistantC1Api['dialogue']
    >,
  availability: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'availability') as ReturnType<
      AssistantC1Api['availability']
    >,
  preview: (text) =>
    ipcRenderer.invoke('assistant-exchange:c1', 'preview', text) as ReturnType<
      AssistantC1Api['preview']
    >,
  cancel: () =>
    ipcRenderer.invoke('assistant-exchange:c1', 'cancel') as ReturnType<
      AssistantC1Api['cancel']
    >,
  send: (id) =>
    ipcRenderer.invoke('assistant-exchange:c1', 'send', id) as ReturnType<
      AssistantC1Api['send']
    >,
  status: (id) =>
    ipcRenderer.invoke('assistant-exchange:c1', 'status', id) as ReturnType<
      AssistantC1Api['status']
    >,
  setCredential: (credential) =>
    ipcRenderer.invoke(
      'assistant-exchange:c1',
      'set-credential',
      credential,
    ) as ReturnType<AssistantC1Api['setCredential']>,
};

contextBridge.exposeInMainWorld('assistantExchange', api);
