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
  resumePending?: true;
  replacement?: 'import' | 'restore' | 'clean-slate' | 'reset' | 'rotation';
  replacementReady?: true;
  awaitingReviewSync?: true;
  backup?: JournalSettingsBackup;
  installing?: true;
}

interface JournalProfileDb extends DBSchema {
  profile: { key: 'area'; value: JournalArea };
}

const DB_NAME = 'sup-journal-profile';
const AREA_LOCK = 'sup-journal-profile-owner';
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
    !hasValidPause(area) ||
    (area.awaitingReviewSync !== undefined &&
      (area.awaitingReviewSync !== true || area.subject === null)) ||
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

const hasValidPause = (area: Record<string, unknown>): boolean => {
  const { phase, resumePending, replacement, replacementReady, subject, backup } = area;
  if (
    replacementReady !== undefined &&
    (replacementReady !== true || (replacement !== 'import' && replacement !== 'restore'))
  ) {
    return false;
  }
  if (replacement !== undefined) {
    const reasons: readonly unknown[] = [
      'import',
      'restore',
      'clean-slate',
      'reset',
      'rotation',
    ];
    return (
      (phase === 'paused' || (replacementReady === true && area.installing === true)) &&
      resumePending === undefined &&
      reasons.includes(replacement)
    );
  }
  return (
    resumePending === undefined ||
    (resumePending === true &&
      phase === 'paused' &&
      subject !== null &&
      backup === undefined)
  );
};

export const writeJournalArea = async (
  db: IDBPDatabase<JournalProfileDb>,
  area: JournalArea,
): Promise<void> => {
  const tx = db.transaction('profile', 'readwrite', { durability: 'strict' });
  await Promise.all([tx.store.put(area, 'area'), tx.done]);
};

export const restoreJournalSettings = async (
  area: JournalArea,
  restore: (backup: JournalSettingsBackup) => Promise<void>,
  record: (area: JournalArea) => Promise<void>,
): Promise<JournalArea> => {
  const { backup } = area;
  if (!backup) return area;
  const pending = { ...area, installing: undefined, phase: 'paused' } as const;
  await record(pending);
  await restore(backup);
  const recovered = { ...pending, backup: undefined };
  await record(recovered);
  return recovered;
};

/** Resolves after the first ownership decision, before Angular starts. */
export const takeJournalAreaOwnership = async (
  onOwned: (db: IDBPDatabase<JournalProfileDb>, area: JournalArea) => void,
): Promise<void> => {
  const locks = (navigator as Partial<Navigator>).locks;
  if (!locks) return;
  let beforeAppInit = true;
  let finishInitial!: () => void;
  const initial = new Promise<void>((resolve) => (finishInitial = resolve));
  const hold = new Promise<never>(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const takeOwnership = async (allowNew: boolean): Promise<void> => {
    try {
      const inventory = await indexedDB.databases();
      const clean = allowNew && beforeAppInit && inspectNewJournalArea(inventory);
      const db = await openJournalAreaStore();
      const area = await readJournalArea(db);
      if (!area && clean && beforeAppInit) clearTimeout(timer);
      const owned: JournalArea = area ?? {
        id: crypto.randomUUID(),
        clean: clean && beforeAppInit,
        endpoint: null,
        subject: null,
        phase: 'paused',
      };
      await writeJournalArea(db, owned);
      onOwned(db, owned);
    } finally {
      finishInitial();
    }
    // The browser releases the lock when its owning document is destroyed.
    return hold;
  };
  try {
    const acquire = locks.request(AREA_LOCK, { ifAvailable: true }, (lock) => {
      if (lock) return takeOwnership(true);
      // On handoff this app can no longer attest that storage was initially empty.
      void locks.request(AREA_LOCK, () => takeOwnership(false)).catch(finishInitial);
      finishInitial();
      return undefined;
    });
    void acquire.catch(finishInitial);
    await Promise.race([
      initial,
      new Promise<void>((resolve) => (timer = setTimeout(resolve, 3000))),
    ]);
  } finally {
    beforeAppInit = false;
    clearTimeout(timer);
  }
};
