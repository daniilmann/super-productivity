import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BrowserWindow, session } from 'electron';
import type { BrowserWindowConstructorOptions } from 'electron';
import { assertSecureWebPreferences } from '../web-preferences-guard';

export const PAGE = join(__dirname, 'index.html');
export const PAGE_URL = pathToFileURL(PAGE).href;
const RESOURCE_URLS = new Set([
  PAGE_URL,
  pathToFileURL(join(__dirname, 'renderer.js')).href,
  pathToFileURL(join(__dirname, 'dialogue-view.js')).href,
  pathToFileURL(join(__dirname, 'surface-view.js')).href,
  pathToFileURL(join(__dirname, 'c1-status-view.js')).href,
  pathToFileURL(join(__dirname, 'surface.css')).href,
]);

export const createC1Window = (parent: BrowserWindow): BrowserWindow => {
  const localSession = session.fromPartition('assistant-exchange', { cache: false });
  localSession.setPermissionCheckHandler(() => false);
  localSession.setPermissionRequestHandler((_contents, _permission, respond) => {
    respond(false);
  });
  localSession.webRequest.onBeforeRequest(({ url }, respond) => {
    respond({ cancel: !RESOURCE_URLS.has(url) });
  });
  const webPreferences: BrowserWindowConstructorOptions['webPreferences'] = {
    session: localSession,
    preload: join(__dirname, 'preload.js'),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webSecurity: true,
    webviewTag: false,
    allowRunningInsecureContent: false,
    disableDialogs: true,
    devTools: false,
    spellcheck: false,
  };
  assertSecureWebPreferences(webPreferences, 'assistant-exchange');
  return new BrowserWindow({
    parent,
    title: 'Ассистент Planner',
    show: false,
    width: 660,
    height: 650,
    webPreferences,
  });
};
