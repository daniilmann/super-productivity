import type {
  KrLine,
  KrWriteScope,
} from '../../../electron/assistant-exchange/kr-host-protocol';
import { isKrKey } from './assistant-kr-journal-projection';
import { sameKrReadbackLine } from './assistant-kr-readback-format';
import type {
  KrReadAuthorityCapture,
  KrReadAuthorityPort,
} from './assistant-kr-readback-ports';

export const bindKrSessionAuthority = (
  line: KrLine,
  capture: KrReadAuthorityCapture | undefined,
  isLive: () => boolean,
): { authority: KrReadAuthorityPort; isCurrent: () => boolean } => {
  const deadline = capture && performance.now() + Math.max(0, capture.until - Date.now());
  let revoked = false;
  const isCurrent = (): boolean => {
    revoked ||=
      !isLive() ||
      (!!capture && Date.now() >= capture.until) ||
      (deadline !== undefined && performance.now() >= deadline);
    return !revoked;
  };
  return {
    isCurrent,
    authority: {
      open: (scope) =>
        Promise.resolve(
          capture &&
            isCurrent() &&
            sameKrReadbackLine(line, scope) &&
            scope.profileId === line.profileId &&
            scope.generation === line.generation
            ? { ...capture, isCurrent }
            : undefined,
        ),
    },
  };
};

const isWriteScope = (scope: KrWriteScope | undefined): scope is KrWriteScope =>
  !!scope &&
  typeof scope.krRef === 'string' &&
  isKrKey(scope.krRef) &&
  Number.isSafeInteger(scope.selectionGeneration) &&
  scope.selectionGeneration > 0;

export const createKrWriteAuthority = (): {
  authorize(scope: KrWriteScope): boolean;
  revoke(scope: KrWriteScope): boolean;
  permits(krRef?: string, scope?: KrWriteScope): boolean;
  permitsScoped(krRef: string, scope: KrWriteScope): boolean;
} => {
  let active: KrWriteScope | undefined;
  let latest = 0;
  const revoked = new Map<number, string>();
  const matchesActive = ({ krRef, selectionGeneration }: KrWriteScope): boolean =>
    active?.krRef === krRef && active.selectionGeneration === selectionGeneration;
  const permitsScoped = (krRef: string | undefined, scope: KrWriteScope): boolean =>
    isWriteScope(scope) && scope.krRef === krRef && matchesActive(scope);
  return {
    authorize: (scope) => {
      if (!isWriteScope(scope)) return false;
      if (active) return matchesActive(scope);
      if (scope.selectionGeneration <= latest) return false;
      latest = scope.selectionGeneration;
      active = { ...scope };
      return true;
    },
    revoke: (scope) => {
      if (!isWriteScope(scope)) return false;
      const { selectionGeneration, krRef } = scope;
      if (revoked.has(selectionGeneration))
        return revoked.get(selectionGeneration) === krRef;
      if (active ? !matchesActive(scope) : selectionGeneration <= latest) return false;
      // This also fences a grant whose delivery or reply was interrupted.
      latest = selectionGeneration;
      revoked.set(selectionGeneration, krRef);
      active = undefined;
      return true;
    },
    permits: (krRef, scope) =>
      scope === undefined ? latest === 0 : permitsScoped(krRef, scope),
    permitsScoped,
  };
};
