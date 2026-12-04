import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { dialog } from 'electron';
import type { BrowserWindow } from 'electron';
import type { KrReadAuthorityCapture } from '../../src/app/plugins/assistant-kr-readback-ports';
import { jcs, sha256 } from './kr-format';
import type { KrOwnerProfile, KrProfilePublicKey } from './kr-profile';
import {
  captureKrPublicProfile,
  fingerprintKrPublicKey,
  MAX_KR_PUBLIC_PROFILE_BYTES,
  readKrPublicProfile,
} from './kr-public-registry';
import type { KrPublicProfile } from './kr-public-registry';
import { verifyAssistantPluginArchive } from './plugin-archive';
import type { AssistantPluginArchiveStore } from './plugin-archive-store';

export interface KrProfileSetup {
  hasAdmission(): boolean;
  choose(window: BrowserWindow, signal: AbortSignal): Promise<boolean>;
  revoke(window: BrowserWindow, signal: AbortSignal): Promise<boolean>;
  createKey(signal: AbortSignal): Promise<KrProfilePublicKey | undefined>;
}

const readOwnerFile = async (path: string): Promise<KrPublicProfile | undefined> => {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_KR_PUBLIC_PROFILE_BYTES) return undefined;
    const buffer = Buffer.alloc(MAX_KR_PUBLIC_PROFILE_BYTES + 1);
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await file.read(buffer, read, buffer.length - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    const bytes = buffer.subarray(0, read);
    const text = bytes.toString('utf8');
    return Buffer.from(text).equals(bytes) ? readKrPublicProfile(text) : undefined;
  } finally {
    await file.close();
  }
};

export const createKrProfileSetup = (
  profile: KrOwnerProfile,
  checkStock: (
    authority: KrReadAuthorityCapture,
    signal: AbortSignal,
  ) => Promise<boolean>,
  archive?: AssistantPluginArchiveStore,
): KrProfileSetup => ({
  hasAdmission: () => profile.hasAdmission(),
  choose: async (window, signal) => {
    const isLive = (): boolean => !signal.aborted;
    if (archive && !verifyAssistantPluginArchive(await archive.read())) {
      if (!isLive()) return false;
      const zip = await dialog.showOpenDialog(window, {
        title: 'Выбрать исходный ZIP SP Telos',
        filters: [{ name: 'Архив SP Telos', extensions: ['zip'] }],
        properties: ['openFile'],
      });
      if (zip.canceled || !isLive() || zip.filePaths.length !== 1) return false;
      if (!(await archive.importFile(zip.filePaths[0], isLive)) || !isLive())
        return false;
      if (profile.getActiveScope()) {
        window.close();
        return true;
      }
    }
    const selection = await dialog.showOpenDialog(window, {
      title: 'Выбрать публичный реестр SP Telos',
      filters: [{ name: 'Публичный реестр JSON', extensions: ['json'] }],
      properties: ['openFile'],
    });
    if (selection.canceled || !isLive() || selection.filePaths.length !== 1) return false;
    const candidate = await readOwnerFile(selection.filePaths[0]);
    if (!isLive() || !candidate || !profile.canAccept(candidate)) return false;
    const authority = captureKrPublicProfile(candidate);
    if (!authority || !(await checkStock(authority, signal)) || !isLive()) return false;

    const { registry, profileId } = candidate;
    const { lineId, httpsOrigin, accountId } = registry.line;
    const details = [
      `Линия: ${lineId}`,
      `Сервер: ${httpsOrigin}`,
      `Аккаунт SuperSync: ${accountId}`,
      `Этот профиль: ${profileId}`,
      `Редакция: ${registry.revision}`,
      `SHA-256 конфигурации: ${sha256(jcs(candidate))}`,
      `Действует до: ${new Date(registry.until).toISOString()}`,
      ...registry.signers
        .filter(({ trust }) => trust.state === 'active')
        .map(
          ({ scope, publicKeySpki }) =>
            `${scope.profileId} · поколение ${String(scope.generation)}\n${fingerprintKrPublicKey(publicKeySpki)}`,
        ),
      ...registry.signers.flatMap(({ scope, publicKeySpki, trust }) =>
        trust.state === 'closed'
          ? [
              `${scope.profileId} · закрытое поколение ${String(scope.generation)} · ${String(trust.outcomeDigests.length)} хешей\n` +
                fingerprintKrPublicKey(publicKeySpki),
            ]
          : [],
      ),
    ];
    const { response } = await dialog.showMessageBox(window, {
      type: 'question',
      message: 'Принять эту редакцию публичного реестра?',
      detail: details.join('\n'),
      buttons: ['Отмена', 'Принять редакцию'],
      cancelId: 0,
      defaultId: 0,
    });
    return (
      response === 1 &&
      isLive() &&
      profile.accept(candidate, signal, (accepted) => checkStock(accepted, signal))
    );
  },
  revoke: async (window, signal) => {
    const { response } = await dialog.showMessageBox(window, {
      type: 'question',
      message: 'Отозвать допуск SP Telos?',
      detail:
        'Для нового допуска потребуется новая редакция с новыми поколениями профилей.',
      buttons: ['Отмена', 'Отозвать допуск'],
      cancelId: 0,
      defaultId: 0,
    });
    return response === 1 && !signal.aborted && profile.revoke(signal);
  },
  createKey: (signal) => profile.createKey(signal),
});
