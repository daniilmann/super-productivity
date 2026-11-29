import { DBSchema, IDBPDatabase, openDB } from 'idb';
import type { SyncConfig } from '../../features/config/global-config.model';
import type { SuperSyncPrivateCfg } from '@sp/sync-providers/super-sync';

export type JournalPublicSettings = Pick<
  SyncConfig,
  | 'isEnabled'
  | 'syncProvider'
  | 'syncInterval'
  | 'isEncryptionEnabled'
  | 'isCompressionEnabled'
  | 'isManualSyncOnly'
  | 'isUseSplitSyncFiles'
>;

export interface JournalSettingsBackup {
  publicConfig: JournalPublicSettings;
  privateConfig: SuperSyncPrivateCfg | null;
  restorePrivateConfig: boolean;
}

export interface JournalArea {
  id: string;
  clean: boolean;
  endpoint: string | null;
  subject: number | null;
  phase: 'paused' | 'active';
  backup?: JournalSettingsBackup;
  installing?: true;
}

interface JournalProfileDb extends DBSchema {
  profile: { key: 'area'; value: JournalArea };
}

const DB_NAME = 'sup-journal-profile';
const NON_DATA_KEYS = new Set([
  'SUP_ONBOARDING_PRESET_DONE',
  'SUP_ONBOARDING_HINTS_DONE',
  'SUP_IS_SHOW_TOUR',
  'SUP_EXAMPLE_TASKS_CREATED',
]);

export const inspectNewJournalArea = (inventory: IDBDatabaseInfo[]): boolean =>
  inventory.length === 0 &&
  Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index),
  ).every((key) => key !== null && NON_DATA_KEYS.has(key));

export const openJournalAreaStore = (): Promise<IDBPDatabase<JournalProfileDb>> =>
  openDB<JournalProfileDb>(DB_NAME, 1, {
    upgrade: (db) => {
      db.createObjectStore('profile');
    },
  });

export const readJournalArea = async (
  db: IDBPDatabase<JournalProfileDb>,
): Promise<JournalArea | undefined> => {
  const stored: unknown = await db.get('profile', 'area');
  if (stored === undefined) return undefined;
  if (typeof stored !== 'object' || !stored) {
    throw new Error('Invalid journal profile state');
  }
  const area = stored as Record<string, unknown>;
  if (
    !area.id ||
    typeof area.id !== 'string' ||
    typeof area.clean !== 'boolean' ||
    (area.endpoint !== null && typeof area.endpoint !== 'string') ||
    (area.subject !== null &&
      (typeof area.subject !== 'number' ||
        !Number.isSafeInteger(area.subject) ||
        area.subject <= 0 ||
        !area.endpoint)) ||
    (area.phase !== 'paused' && area.phase !== 'active') ||
    (area.phase === 'active' &&
      !area.installing &&
      (area.subject === null || area.backup)) ||
    (area.installing !== undefined &&
      (area.installing !== true || area.phase !== 'active' || !area.backup))
  ) {
    throw new Error('Invalid journal profile state');
  }
  return stored as JournalArea;
};

export const writeJournalArea = async (
  db: IDBPDatabase<JournalProfileDb>,
  area: JournalArea,
): Promise<void> => {
  const tx = db.transaction('profile', 'readwrite', { durability: 'strict' });
  await Promise.all([tx.store.put(area, 'area'), tx.done]);
};
