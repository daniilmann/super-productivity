import { contextBridge, ipcRenderer } from 'electron';

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('assistantPlugin', {
    openConsent: (): Promise<boolean> =>
      ipcRenderer.invoke('assistant-plugin:open-consent') as Promise<boolean>,
  });
}
