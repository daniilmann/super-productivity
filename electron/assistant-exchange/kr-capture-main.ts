import { randomUUID } from 'node:crypto';
import { powerMonitor } from 'electron';
import type {
  BrowserWindow,
  IpcMainEvent,
  IpcMainInvokeEvent,
  WebFrameMain,
} from 'electron';
import { getIsLocked, getIsQuiting } from '../shared-state';
import {
  assembleKrCapture,
  isCapturePosition,
  isCaptureRow,
  isCaptureStock,
} from './kr-capture-format';
import {
  KR_CAPTURE_BIND,
  KR_CAPTURE_READY,
  KR_CAPTURE_WRITE,
  KR_CAPTURE_MAX_BYTES,
  KR_CAPTURE_MAX_ROWS,
} from './kr-capture-protocol';
import type {
  KrArchiveIdentity,
  KrCaptureBinding,
  KrCapturedRow,
} from './kr-capture-protocol';
import { createKrCaptureStore } from './kr-capture-store';
import { isRecord, jcs, sha256 } from './kr-format';
import type { AssistantProfilePort } from './plugin-loader';
import { captureKrReadAuthority, readKrBinding } from './kr-read-authority';

type Archive = ReturnType<typeof createKrCaptureStore>;
type Prepared = NonNullable<Awaited<ReturnType<Archive['prepare']>>>;

interface BoundCapture {
  readonly message: KrCaptureBinding;
  readonly identity: KrArchiveIdentity;
}

interface Candidate {
  readonly rows: KrCapturedRow[];
  readonly ids: Set<string>;
  bytes: number;
  sealed: boolean;
  prepared?: Prepared;
}

const readBinding = (
  profile: AssistantProfilePort,
):
  | (Omit<BoundCapture, 'message'> & { authority: KrCaptureBinding['authority'] })
  | undefined => {
  const scope = profile.getActiveScope();
  const binding = scope && readKrBinding(scope, profile.getKrBinding);
  const registry = profile.getKrRegistry?.();
  const authority =
    binding && captureKrReadAuthority(binding.line, profile.getKrReadAuthority);
  if (!authority || !registry || registry.revision !== authority.registryRevision)
    return undefined;
  return {
    authority,
    identity: {
      scope: authority.scope,
      registryRevision: authority.registryRevision,
      registryDigest: sha256(jcs(registry)),
      authorityUntil: registry.signers.reduce(
        (until, { trust }) =>
          trust.state === 'active' ? Math.min(until, trust.until) : until,
        authority.until,
      ),
    },
  };
};

const appendPage = (candidate: Candidate, rows: unknown): boolean => {
  if (
    candidate.sealed ||
    !Array.isArray(rows) ||
    !rows.length ||
    rows.length > 500 ||
    candidate.rows.length + rows.length > KR_CAPTURE_MAX_ROWS
  )
    return false;
  for (const row of rows as unknown[]) {
    if (
      !isCaptureRow(row) ||
      row.position.serverSeq !== candidate.rows.length + 1 ||
      candidate.ids.has(row.position.opId)
    )
      return false;
    candidate.bytes += Buffer.byteLength(jcs(row));
    if (candidate.bytes > KR_CAPTURE_MAX_BYTES) return false;
    candidate.rows.push(row);
    candidate.ids.add(row.position.opId);
  }
  return true;
};

export const installKrCapture = (
  parent: BrowserWindow,
  stockPage: string,
  profile: AssistantProfilePort,
  archive: Archive,
  refreshProfile: () => void,
): void => {
  const contents = parent.webContents;
  let frame: WebFrameMain | undefined;
  let bound: BoundCapture | undefined;
  let candidate: Candidate | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  const isStock = (value: WebFrameMain | undefined | null): value is WebFrameMain =>
    !!value &&
    !contents.isDestroyed() &&
    !value.detached &&
    value === contents.mainFrame &&
    value.url.split('#', 1)[0] === stockPage;
  const isEvent = (event: IpcMainEvent | IpcMainInvokeEvent): boolean =>
    event.sender === contents && isStock(event.senderFrame);
  const discard = (): void => {
    candidate?.prepared?.discard();
    candidate = undefined;
  };

  const bind = (): void => {
    clearTimeout(expiry);
    try {
      const current = readBinding(profile);
      const mayCapture = !getIsLocked() && !getIsQuiting();
      if (
        current &&
        bound &&
        mayCapture &&
        jcs(current.identity) === jcs(bound.identity)
      ) {
        const { authorityUntil } = bound.identity;
        expiry = setTimeout(
          bind,
          Math.min(2_147_483_647, Math.max(1, authorityUntil - Date.now())),
        );
        expiry.unref();
        return;
      }
      discard();
      bound = undefined;
      archive.bind(current?.identity ?? null);
      if (current && mayCapture) {
        bound = {
          message: { id: randomUUID(), authority: current.authority },
          identity: current.identity,
        };
        expiry = setTimeout(
          bind,
          Math.min(
            2_147_483_647,
            Math.max(1, current.identity.authorityUntil - Date.now()),
          ),
        );
        expiry.unref();
      }
    } catch {
      discard();
      bound = undefined;
    }
    if (isStock(frame)) frame.send(KR_CAPTURE_BIND, bound?.message ?? null);
  };

  const isCurrent = (at: BoundCapture): boolean => {
    const current = readBinding(profile);
    return (
      at === bound &&
      isStock(frame) &&
      !getIsLocked() &&
      !getIsQuiting() &&
      !!current &&
      jcs(at.identity) === jcs(current.identity)
    );
  };

  const receive = async (
    at: BoundCapture,
    command: Record<string, unknown>,
  ): Promise<boolean> => {
    const { identity } = at;
    const count = Object.keys(command).length;
    switch (command.action) {
      case 'invalidate':
      case 'begin':
        if (count !== 1) return false;
        discard();
        archive.invalidate(identity);
        if (command.action === 'begin')
          candidate = { rows: [], ids: new Set(), bytes: 0, sealed: false };
        return true;
      case 'page':
        if (count === 2 && candidate && appendPage(candidate, command.rows)) return true;
        discard();
        return false;
      case 'prepare': {
        const pending = candidate;
        if (
          count !== 3 ||
          !pending ||
          pending.sealed ||
          pending.rows.length !== command.head ||
          !isCaptureStock(command.physical)
        )
          return false;
        pending.sealed = true;
        const capture = assembleKrCapture(
          identity,
          at.message.authority.initial.anchor,
          pending.rows,
          command.physical,
        );
        if (!capture) return false;
        const prepared = await archive.prepare(capture);
        if (!prepared) return false;
        if (candidate !== pending || !isCurrent(at)) {
          prepared.discard();
          return false;
        }
        pending.prepared = prepared;
        return true;
      }
      case 'commit': {
        const pending = candidate;
        if (count !== 2 || !pending?.prepared || pending.rows.length !== command.head)
          return false;
        try {
          return pending.prepared.commit(() => isCurrent(at));
        } finally {
          discard();
        }
      }
      case 'confirm':
        return (
          count === 2 &&
          !candidate &&
          isCapturePosition(command.head) &&
          archive.confirm(identity, command.head)
        );
      default:
        return false;
    }
  };

  contents.ipc.on(KR_CAPTURE_READY, (event) => {
    if (!isEvent(event) || !event.senderFrame) return;
    if (frame !== event.senderFrame) {
      frame = event.senderFrame;
      discard();
    }
    bind();
    if (bound) frame.send(KR_CAPTURE_BIND, bound.message);
  });
  contents.ipc.handle(
    KR_CAPTURE_WRITE,
    async (event, id: unknown, command: unknown, ...extra: unknown[]) => {
      const at = bound;
      if (
        !isEvent(event) ||
        event.senderFrame !== frame ||
        !at ||
        at.message.id !== id ||
        extra.length ||
        !isRecord(command)
      )
        return false;
      try {
        return isCurrent(at) && (await receive(at, command));
      } catch {
        discard();
        return false;
      }
    },
  );
  const unsubscribe = profile.onScopeChanged(bind);
  const refresh = (): void => {
    refreshProfile();
    bind();
  };
  powerMonitor.on('lock-screen', bind);
  powerMonitor.on('suspend', bind);
  powerMonitor.on('unlock-screen', refresh);
  powerMonitor.on('resume', refresh);
  contents.on('did-navigate', () => {
    if (frame) {
      frame = undefined;
      bound = undefined;
      discard();
    }
  });
  contents.once('destroyed', () => {
    clearTimeout(expiry);
    discard();
    unsubscribe();
    powerMonitor.off('lock-screen', bind);
    powerMonitor.off('suspend', bind);
    powerMonitor.off('unlock-screen', refresh);
    powerMonitor.off('resume', refresh);
  });
  refresh();
};
