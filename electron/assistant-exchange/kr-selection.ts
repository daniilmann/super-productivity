import { isKrRef } from './kr-format';
import type { KrHostChannel } from './kr-host-channel';
import type { KrWriteScope } from './kr-host-protocol';

/** A verified host document is opened for one C1 and at most one KR selection. */
export const createKrSelection = (
  krRef: string | undefined,
  host: KrHostChannel,
  isLive: () => boolean,
): KrSelection => {
  const scope = krRef && isKrRef(krRef) ? { krRef, selectionGeneration: 1 } : undefined;
  let state: 'unconfirmed' | 'active' | 'revoking' | 'removed' = 'unconfirmed';
  let grant: Promise<boolean> | undefined;
  let revoke: Promise<boolean> | undefined;

  const permits = (expected: KrWriteScope): boolean =>
    scope === expected && state === 'active' && isLive();

  return {
    capture: (ref) => (scope?.krRef === ref && permits(scope) ? scope : undefined),
    permits,
    authorize: () => {
      if (!scope || !isLive() || state === 'revoking' || state === 'removed')
        return Promise.resolve(false);
      if (state === 'active') return Promise.resolve(true);
      return (grant ??= host
        .request({ operation: 'authorizeKrWrite', scope })
        .catch(() => undefined)
        .then((accepted) => {
          if (accepted !== true || state !== 'unconfirmed' || !isLive()) return false;
          state = 'active';
          return true;
        })
        .finally(() => {
          grant = undefined;
        }));
    },
    remove: () => {
      if (!scope || state === 'removed') return Promise.resolve(true);
      if (!isLive()) return Promise.resolve(false);
      state = 'revoking';
      // Do not wait for a grant reply. The host can fence even an undelivered grant.
      return (revoke ??= host
        .request({ operation: 'revokeKrWrite', scope })
        .catch(() => undefined)
        .then((removed) => {
          if (removed !== true || !isLive()) return false;
          state = 'removed';
          return true;
        })
        .finally(() => {
          revoke = undefined;
        }));
    },
  };
};

export interface KrSelection {
  capture(krRef: string): KrWriteScope | undefined;
  permits: (expected: KrWriteScope) => boolean;
  authorize(): Promise<boolean>;
  remove(): Promise<boolean>;
}
