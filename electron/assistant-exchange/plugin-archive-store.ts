import { randomUUID } from 'node:crypto';
import { constants, renameSync, watch } from 'node:fs';
import { open, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_ASSISTANT_ZIP_BYTES, verifyAssistantPluginArchive } from './plugin-archive';

export const OFFER_ASSISTANT_ARCHIVE = 'assistant-plugin:offer-archive';

const ARCHIVE_NAME = 'assistant-plugin-archive.zip';

const readZip = async (path: string): Promise<Buffer | undefined> => {
  try {
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !stat.size || stat.size > MAX_ASSISTANT_ZIP_BYTES)
        return undefined;
      const bytes = Buffer.alloc(stat.size + 1);
      let total = 0;
      while (total < bytes.length) {
        const { bytesRead } = await file.read(bytes, total, bytes.length - total, total);
        if (!bytesRead) break;
        total += bytesRead;
      }
      return total === stat.size ? bytes.subarray(0, total) : undefined;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
};

export interface AssistantPluginArchiveStore {
  read(): Promise<Buffer | undefined>;
  onChanged?(invalidate: () => void): () => void;
  offer(candidate: unknown, isCurrent: () => boolean): Promise<boolean>;
  importFile(path: string, isCurrent: () => boolean): Promise<boolean>;
}

export const createAssistantPluginArchiveStore = (
  profilePath: string,
): AssistantPluginArchiveStore => {
  const path = join(profilePath, ARCHIVE_NAME);
  const read = (): Promise<Buffer | undefined> => readZip(path);
  const offer = async (
    candidate: unknown,
    isCurrent: () => boolean,
  ): Promise<boolean> => {
    if (!isCurrent()) return false;
    const bytes = verifyAssistantPluginArchive(candidate);
    if (!bytes) return false;
    if (verifyAssistantPluginArchive(await read())) return isCurrent();
    if (!isCurrent()) return false;
    const pending = join(profilePath, `.assistant-plugin-archive-${randomUUID()}.tmp`);
    try {
      await writeFile(pending, bytes, { mode: 0o600, flag: 'wx' });
      if (!isCurrent()) return false;
      // Publish in the same turn as the final document/picker check.
      renameSync(pending, path);
      return true;
    } catch {
      return false;
    } finally {
      await unlink(pending).catch(() => undefined);
    }
  };
  return {
    read,
    onChanged: (invalidate) => {
      const watcher = watch(profilePath, { persistent: false }, (_event, name) => {
        if (!name || name === ARCHIVE_NAME) invalidate();
      });
      watcher.on('error', () => {
        invalidate();
        watcher.close();
      });
      return () => {
        watcher.close();
      };
    },
    offer,
    importFile: async (source, isCurrent) => offer(await readZip(source), isCurrent),
  };
};
