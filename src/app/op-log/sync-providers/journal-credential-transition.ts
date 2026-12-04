import type { DBSchema, IDBPDatabase } from 'idb';
import { SyncLog } from '../../core/log';

export interface SyncCredentialsDb extends DBSchema {
  credentials: { key: string; value: unknown };
}

// The live key and the staging key share a transaction only during installation.
// Ordinary consumers of the credential store never read the staging key.
export const journalCredentialTransition = <Config>(
  open: () => Promise<IDBPDatabase<SyncCredentialsDb>>,
  liveKey: string,
  setVisible: (config: Config | null) => void,
  notify: (config: Config) => void,
): JournalCredentialTransition<Config> => {
  const stagingKey = liveKey + ':journal-stage';

  const replace = async (config: Config | null): Promise<void> => {
    const db = await open();
    const tx = db.transaction('credentials', 'readwrite', { durability: 'strict' });
    await Promise.all([
      config === null ? tx.store.delete(liveKey) : tx.store.put(config, liveKey),
      tx.store.delete(stagingKey),
      tx.done,
    ]);
  };

  return {
    stage: async (config) => {
      const snapshot = structuredClone(config);
      const db = await open();
      const tx = db.transaction('credentials', 'readwrite', { durability: 'strict' });
      await Promise.all([tx.store.put(snapshot, stagingKey), tx.done]);
      return {
        install: async () => {
          const installTx = db.transaction('credentials', 'readwrite', {
            durability: 'strict',
          });
          const stored = await installTx.store.get(stagingKey);
          if (JSON.stringify(stored) !== JSON.stringify(snapshot)) {
            await installTx.done;
            throw new Error('Staged sync credential could not be confirmed');
          }
          await Promise.all([
            installTx.store.put(stored, liveKey),
            installTx.store.delete(stagingKey),
            installTx.done,
          ]);
        },
        publish: () => {
          setVisible(snapshot);
          try {
            notify(structuredClone(snapshot));
          } catch {
            SyncLog.warn('Journal credential change listener failed');
          }
        },
      };
    },
    restore: async (config) => {
      await replace(config);
      setVisible(config);
    },
  };
};

export interface JournalCredentialTransition<Config> {
  stage(config: Config): Promise<StagedJournalCredential>;
  restore(config: Config | null): Promise<void>;
}

export interface StagedJournalCredential {
  install(): Promise<void>;
  publish(): void;
}
