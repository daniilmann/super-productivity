/**
 * Records the actual storage key used by the stock provider. The host can
 * compare its applied cursor synchronously inside a local journal transaction.
 */
interface CursorObservation {
  read(key: string): void;
  changed(key: string): void;
  onChange(listener: () => void): () => void;
  pin(seq: number): (() => boolean) | undefined;
}

const observations = new WeakMap<object, CursorObservation>();

export const observeSuperSyncCursor = (provider: object): CursorObservation => {
  let keyRead: string | undefined;
  let revision = 0;
  const listeners = new Set<() => void>();
  const observation: CursorObservation = {
    read: (key) => {
      if (key !== keyRead) revision++;
      keyRead = key;
    },
    changed: (key) => {
      if (key !== keyRead) return;
      revision++;
      for (const listener of listeners) listener();
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    pin: (seq) => {
      const key = keyRead;
      const at = revision;
      if (!key || localStorage.getItem(key) !== String(seq)) return undefined;
      return () => at === revision && localStorage.getItem(key) === String(seq);
    },
  };
  observations.set(provider, observation);
  return observation;
};

export const pinSuperSyncCursor = (
  provider: object,
  seq: number,
): (() => boolean) | undefined => observations.get(provider)?.pin(seq);

export const watchSuperSyncCursor = (
  provider: object,
  invalidate: () => void,
): (() => void) | undefined => observations.get(provider)?.onChange(invalidate);
