import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { KrPosition } from '../../src/app/plugins/assistant-kr-readback-ports';
import {
  captureIdentity,
  captureLine,
  isCaptureIdentity,
  isCapturePosition,
  readCapture,
} from './kr-capture-format';
import { KR_CAPTURE_MAX_BYTES } from './kr-capture-protocol';
import type { KrArchiveIdentity, KrWireCapture } from './kr-capture-protocol';
import { isRecord, isUuid, jcs, sha256 } from './kr-format';
import { sameKrPosition } from './kr-live-cut';
import type { KrLine } from './kr-host-protocol';

export const KR_CAPTURE_DIRECTORY = 'assistant-kr-capture-v1';
const selectionFile = 'selection.json';
const pointerLimit = 32 * 1024;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

interface Checkpoint {
  readonly format: 1;
  readonly captureDigest: string;
  readonly minimum: KrPosition;
}

interface Selection {
  readonly format: 1;
  readonly identity: KrArchiveIdentity | null;
  readonly publicationId: string;
  readonly ready: boolean;
  readonly checkpoint: Checkpoint | null;
}

const privateMode = (mode: number, uid: number): boolean =>
  (mode & 0o077) === 0 && uid === process.getuid?.();

const assertPrivateDirectory = (path: string): void => {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || !privateMode(stat.mode, stat.uid))
    throw new Error('Untrusted KR archive directory');
};

const syncDirectory = (path: string): void => {
  const fd = openSync(path, readFlags | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const checkpointFile = (scope: KrLine): string =>
  'line-' + sha256(jcs(captureLine(scope))) + '.json';
const archiveFile = (digest: string): string => 'capture-' + digest + '.json';

const remove = (path: string): void => {
  try {
    unlinkSync(path);
  } catch {
    // Cleanup is optional once the checkpoint has been published.
  }
};

const readTrusted = (path: string, limit: number): string | undefined => {
  let fd: number;
  try {
    fd = openSync(path, readFlags);
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !privateMode(stat.mode, stat.uid) || stat.size > limit)
      throw new Error('Untrusted KR archive file');
    const bytes = Buffer.alloc(stat.size + 1);
    let read = 0;
    while (read < bytes.length) {
      const size = readSync(fd, bytes, read, bytes.length - read, null);
      if (!size) break;
      read += size;
    }
    if (read !== stat.size) throw new Error('KR archive changed during read');
    return bytes.toString('utf8', 0, read);
  } finally {
    closeSync(fd);
  }
};

const readCheckpoint = (value: unknown): Checkpoint => {
  if (
    !isRecord(value) ||
    value.format !== 1 ||
    typeof value.captureDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.captureDigest) ||
    !isCapturePosition(value.minimum)
  )
    throw new Error('Invalid KR archive checkpoint');
  return { format: 1, captureDigest: value.captureDigest, minimum: value.minimum };
};

const readSelection = (bytes: string): Selection => {
  const value: unknown = JSON.parse(bytes);
  if (
    !isRecord(value) ||
    value.format !== 1 ||
    typeof value.ready !== 'boolean' ||
    !isUuid(value.publicationId) ||
    (value.identity !== null &&
      (!isRecord(value.identity) || !isCaptureIdentity(value.identity)))
  )
    throw new Error('Invalid KR archive selection');
  const candidate = value.identity;
  const identity =
    isRecord(candidate) && isCaptureIdentity(candidate)
      ? captureIdentity(candidate)
      : null;
  const checkpoint = value.checkpoint === null ? null : readCheckpoint(value.checkpoint);
  const { publicationId, ready } = value;
  const selection: Selection = { format: 1, identity, checkpoint, publicationId, ready };
  if ((ready && (!identity || !checkpoint)) || jcs(selection) !== bytes)
    throw new Error('Invalid KR selection encoding');
  return selection;
};

const readArchive = (root: string, checkpoint: Checkpoint): KrWireCapture => {
  const bytes = readTrusted(
    join(root, archiveFile(checkpoint.captureDigest)),
    KR_CAPTURE_MAX_BYTES,
  );
  if (!bytes || sha256(bytes) !== checkpoint.captureDigest)
    throw new Error('Missing KR archive bytes');
  const capture = readCapture(bytes);
  if (!capture || !sameKrPosition(checkpoint.minimum, capture.head))
    throw new Error('Unproven KR archive minimum');
  return capture;
};

const readLine = (
  root: string,
  scope: KrLine,
): { checkpoint: Checkpoint; capture: KrWireCapture } | undefined => {
  const bytes = readTrusted(join(root, checkpointFile(scope)), pointerLimit);
  if (!bytes) return undefined;
  const checkpoint = readCheckpoint(JSON.parse(bytes) as unknown);
  const capture = readArchive(root, checkpoint);
  if (jcs(captureLine(capture.scope)) !== jcs(captureLine(scope)))
    throw new Error('Wrong KR archive line');
  return { checkpoint, capture };
};

const freezeCapture = (value: unknown): void => {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeCapture(child);
    Object.freeze(value);
  }
};

export interface KrRetainedCapture {
  readonly capture: KrWireCapture;
  readonly captureDigest: string;
  readonly isCurrent: () => boolean;
}

/** Fixed local adapter input. The trusted installation supplies the root and identity. */
export const openRetainedKrCapture = (
  root: string,
  identity: KrArchiveIdentity,
): KrRetainedCapture | undefined => {
  try {
    assertPrivateDirectory(root);
    const selectionPath = join(root, selectionFile);
    const bytes = readTrusted(selectionPath, pointerLimit);
    const selected = bytes && readSelection(bytes);
    if (
      !selected ||
      !selected.ready ||
      !selected.checkpoint ||
      jcs(selected.identity) !== jcs(identity)
    )
      return undefined;
    const linePath = join(root, checkpointFile(identity.scope));
    const minimum = jcs(selected.checkpoint);
    const isCurrent = (): boolean => {
      try {
        return (
          Date.now() < identity.authorityUntil &&
          readTrusted(selectionPath, pointerLimit) === bytes &&
          readTrusted(linePath, pointerLimit) === minimum
        );
      } catch {
        return false;
      }
    };
    if (!isCurrent()) return undefined;
    const capture = readArchive(root, selected.checkpoint);
    if (jcs(captureIdentity(capture)) !== jcs(identity) || !isCurrent()) return undefined;
    freezeCapture(capture);
    return { capture, captureDigest: selected.checkpoint.captureDigest, isCurrent };
  } catch {
    return undefined;
  }
};

const replace = (root: string, file: string, bytes: string): void => {
  const temp = join(root, '.pointer-' + randomUUID());
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, join(root, file));
    syncDirectory(root);
  } finally {
    remove(temp);
  }
};

interface PreparedCapture {
  commit(isCurrent: () => boolean): boolean;
  discard(): void;
}

interface KrCaptureStore {
  readonly bind: (identity: KrArchiveIdentity | null) => void;
  readonly invalidate: (identity: KrArchiveIdentity) => void;
  readonly prepare: (capture: KrWireCapture) => Promise<PreparedCapture | undefined>;
  readonly confirm: (identity: KrArchiveIdentity, head: KrPosition) => boolean;
}

export const createKrCaptureStore = (root: string): KrCaptureStore => {
  let selection: Selection | undefined;

  const ensure = (): void => {
    try {
      mkdirSync(root, { mode: 0o700 });
      syncDirectory(dirname(root));
    } catch (error) {
      if (!isRecord(error) || error.code !== 'EEXIST') throw error;
    }
    assertPrivateDirectory(root);
  };

  const select = (
    identity: KrArchiveIdentity | null,
    checkpoint: Checkpoint | null,
  ): void => {
    const previous = selection;
    const sameLine =
      identity &&
      previous?.identity &&
      jcs(captureLine(identity.scope)) === jcs(captureLine(previous.identity.scope));
    const state = {
      format: 1 as const,
      identity,
      checkpoint: checkpoint ?? (sameLine ? previous.checkpoint : null),
      ready: !!checkpoint,
    };
    const unchanged =
      previous &&
      jcs(state) ===
        jcs({
          format: previous.format,
          identity: previous.identity,
          checkpoint: previous.checkpoint,
          ready: previous.ready,
        });
    const next = {
      ...state,
      publicationId: unchanged ? previous.publicationId : randomUUID(),
    };
    selection = undefined;
    ensure();
    const onDisk = readTrusted(join(root, selectionFile), pointerLimit);
    if (previous && onDisk !== jcs(previous)) throw new Error('KR selection changed');
    const bytes = jcs(next);
    if (onDisk !== bytes) {
      try {
        replace(root, selectionFile, bytes);
      } catch (error) {
        // A rename whose directory sync failed has an uncertain outcome.
        if (next.ready && readTrusted(join(root, selectionFile), pointerLimit) === bytes)
          remove(join(root, selectionFile));
        throw error;
      }
    }
    selection = next;
  };

  return {
    bind: (identity): void => {
      if (!identity) {
        select(null, null);
        return;
      }
      ensure();
      const bytes = readTrusted(join(root, selectionFile), pointerLimit);
      const current = bytes && readSelection(bytes);
      selection = current || undefined;
      if (!current || jcs(current.identity) !== jcs(identity)) select(identity, null);
    },
    invalidate: (identity): void => {
      select(identity, null);
    },
    prepare: async (capture: KrWireCapture): Promise<PreparedCapture | undefined> => {
      ensure();
      const bytes = jcs(capture);
      if (Buffer.byteLength(bytes) > KR_CAPTURE_MAX_BYTES) return undefined;
      const previous = readLine(root, capture.scope);
      const minimum = selection?.checkpoint?.minimum;
      const retained =
        minimum && previous?.capture.rows.at(minimum.serverSeq - 1)?.position;
      if (minimum && (!retained || !sameKrPosition(minimum, retained))) return undefined;
      if (
        previous &&
        !previous.capture.rows.every((row, i) => {
          const candidate = capture.rows.at(i);
          return candidate && jcs(row) === jcs(candidate);
        })
      )
        return undefined;

      const captureDigest = sha256(bytes);
      const next: Checkpoint = { format: 1, captureDigest, minimum: capture.head };
      const path = join(root, '.capture-' + randomUUID());
      try {
        const file = await open(path, 'wx', 0o600);
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally {
          await file.close();
        }
      } catch (error) {
        remove(path);
        throw error;
      }
      return {
        commit: (isCurrent) => {
          const line = checkpointFile(capture.scope);
          const oldMinimum = previous && jcs(previous.checkpoint);
          if (!isCurrent() || readTrusted(join(root, line), pointerLimit) !== oldMinimum)
            return false;
          renameSync(path, join(root, archiveFile(captureDigest)));
          syncDirectory(root);
          replace(root, line, jcs(next));
          select(captureIdentity(capture), next);
          if (previous && previous.checkpoint.captureDigest !== captureDigest)
            remove(join(root, archiveFile(previous.checkpoint.captureDigest)));
          return true;
        },
        discard: () => {
          remove(path);
        },
      };
    },
    confirm: (identity, head): boolean => {
      const current = readLine(root, identity.scope);
      if (
        !current ||
        !sameKrPosition(current.checkpoint.minimum, head) ||
        jcs(captureIdentity(current.capture)) !== jcs(identity)
      )
        return false;
      select(identity, current.checkpoint);
      return true;
    },
  };
};
