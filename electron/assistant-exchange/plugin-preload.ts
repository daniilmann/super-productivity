import { ipcRenderer } from 'electron';

if (process.isMainFrame) {
  ipcRenderer.once('assistant-plugin:verify-document', () => {
    ipcRenderer.send('assistant-plugin:document-ready');
  });
}
