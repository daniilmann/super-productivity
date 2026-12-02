import type { KrLine } from '../../../electron/assistant-exchange/kr-host-protocol';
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
