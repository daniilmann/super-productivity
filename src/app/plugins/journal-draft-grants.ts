import type {
  JournalDraftConnectionV1,
  JournalDraftGrantV1,
  JournalDraftOperationV1,
  JournalDraftReportV1,
  JournalDraftSettlementV1,
  JournalProfileBindingV1,
} from '../../../packages/plugin-api/src/journal-profile';
import { isJournalKey, isJournalUuid } from './journal-profile-value';
import { isWeeklyCommandId } from './weekly-task-message';

const DB = 'sp-telos-drafts';
const STORE = 'drafts';
const WIPE_MARK = 'meta:last-handled-wipe';
const KNOWN_TYPES = new Set([
  'annual-goal',
  'objective',
  'kr',
  'kr-value',
  'initiative',
  'task-meta',
]);
const isKnownDraft = (key: unknown): boolean => {
  if (typeof key !== 'string') return false;
  const separator = key.indexOf(':');
  return (
    separator > 0 &&
    KNOWN_TYPES.has(key.slice(0, separator)) &&
    isJournalUuid(key.slice(separator + 1))
  );
};
const isWeeklyDraft = (key: unknown): boolean => {
  return (
    typeof key === 'string' &&
    key.startsWith('weekly:') &&
    isWeeklyCommandId(key.slice('weekly:'.length))
  );
};
const WRITE_KEYS = new Set(['write', 'claim', 'update', 'remove', 'wipe-delete']);

const hasFinished = (transaction: IDBTransaction): boolean => {
  try {
    transaction.objectStore(STORE);
    return false;
  } catch (error) {
    return error instanceof DOMException && error.name === 'InvalidStateError';
  }
};

const transactionMode = (operation: unknown): IDBTransactionMode | undefined => {
  if (!operation || typeof operation !== 'object') return undefined;
  const { kind, key } = operation as Record<string, unknown>;
  if (kind === 'list' || kind === 'wipe-snapshot') return 'readonly';
  if (key === WIPE_MARK) {
    if (kind === 'wipe-mark') return 'readwrite';
    return kind === 'read' ? 'readonly' : undefined;
  }
  if (!isJournalKey(key) && !isKnownDraft(key) && !isWeeklyDraft(key)) return undefined;
  if (kind === 'read') return 'readonly';
  if (typeof kind === 'string' && WRITE_KEYS.has(kind)) return 'readwrite';
  return undefined;
};

interface Connection {
  binding: JournalProfileBindingV1;
  token: JournalDraftConnectionV1;
  db: Promise<IDBDatabase | null>;
}

interface Grant {
  connection: Connection;
  db: IDBDatabase;
  mode: IDBTransactionMode;
  state: 'available' | 'started' | 'released' | JournalDraftReportV1;
}

export class JournalDraftGrants {
  private _connection?: Connection;
  private readonly _grants = new Map<JournalDraftGrantV1, Grant>();

  constructor(
    private readonly _generation: (
      binding: JournalProfileBindingV1,
    ) => string | undefined,
    private readonly _reserveEffect: (
      generation: string,
      settled: Promise<boolean>,
    ) => boolean,
    private readonly _canSettleDuringTransition: (
      binding: JournalProfileBindingV1,
    ) => boolean,
  ) {}

  async open(binding: JournalProfileBindingV1): Promise<JournalDraftConnectionV1 | null> {
    if (!this._generation(binding)) return null;
    const existing = this._connection;
    if (existing?.binding !== binding) {
      this.close();
      const connection: Connection = {
        binding,
        token: crypto.randomUUID() as JournalDraftConnectionV1,
        db: this._openDatabase(binding),
      };
      this._connection = connection;
    }
    const current = this._connection;
    if (!current) return null;
    const db = await current.db;
    if (!db || this._connection !== current || !this._generation(binding)) {
      if (this._connection === current) this.close();
      return null;
    }
    return current.token;
  }

  async reserve(
    binding: JournalProfileBindingV1,
    token: JournalDraftConnectionV1,
    operation: JournalDraftOperationV1,
  ): Promise<JournalDraftGrantV1 | null> {
    const connection = this._connection;
    if (
      !connection ||
      connection.binding !== binding ||
      connection.token !== token ||
      !this._generation(binding)
    )
      return null;
    const mode = transactionMode(operation);
    if (!mode) return null;
    const db = await connection.db;
    if (!db || this._connection !== connection || !this._generation(binding)) return null;
    const grant = crypto.randomUUID() as JournalDraftGrantV1;
    this._grants.set(grant, { connection, db, mode, state: 'available' });
    return grant;
  }

  consume(
    binding: JournalProfileBindingV1,
    token: JournalDraftGrantV1,
  ): IDBTransaction | null {
    const grant = this._getGrant(binding, token);
    const generation = this._generation(binding);
    if (
      !grant ||
      grant.connection !== this._connection ||
      grant.state !== 'available' ||
      !generation
    )
      return null;

    const settle = this._reserve(generation);
    if (!settle) return null;
    grant.state = 'started';
    const finish = (state: JournalDraftReportV1): void => {
      grant.state = state;
      settle();
    };

    let transaction: IDBTransaction;
    try {
      transaction = grant.db.transaction(STORE, grant.mode);
    } catch {
      finish('open-failed');
      return null;
    }
    this._observe(transaction, finish);
    return transaction;
  }

  release(
    binding: JournalProfileBindingV1,
    token: JournalDraftGrantV1,
  ): Promise<JournalDraftSettlementV1> {
    const grant = this._getSettlementGrant(binding, token);
    if (!grant) return Promise.resolve('unknown');
    if (grant.state === 'started') return Promise.resolve('pending');
    if (grant.state === 'available') grant.state = 'released';
    return Promise.resolve('settled');
  }

  report(
    binding: JournalProfileBindingV1,
    token: JournalDraftGrantV1,
    outcome: JournalDraftReportV1,
  ): Promise<JournalDraftSettlementV1> {
    const grant = this._getSettlementGrant(binding, token);
    if (grant?.state === 'started') return Promise.resolve('pending');
    if (!grant || grant.state === 'available' || grant.state === 'released')
      return Promise.resolve('unknown');
    return Promise.resolve(grant.state === outcome ? 'settled' : 'unknown');
  }

  close(): void {
    const connection = this._connection;
    this._connection = undefined;
    if (!connection) return;
    for (const grant of this._grants.values()) {
      if (grant.connection === connection && grant.state === 'available') {
        grant.state = 'released';
      }
    }
    // IDB closes after outstanding transactions, whose listeners belong to the host.
    void connection.db.then((db) => {
      db?.close();
    });
  }

  private _getGrant(
    binding: JournalProfileBindingV1,
    token: JournalDraftGrantV1,
  ): Grant | undefined {
    const grant = this._grants.get(token);
    return grant?.connection.binding === binding ? grant : undefined;
  }

  private _getSettlementGrant(
    binding: JournalProfileBindingV1,
    token: JournalDraftGrantV1,
  ): Grant | undefined {
    const grant = this._getGrant(binding, token);
    if (!grant) return undefined;
    if (this._generation(binding)) return grant;
    return grant.state !== 'available' &&
      grant.state !== 'released' &&
      this._canSettleDuringTransition(binding)
      ? grant
      : undefined;
  }

  private _reserve(generation: string): (() => void) | undefined {
    let finish!: (proven: boolean) => void;
    const settled = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    return this._reserveEffect(generation, settled)
      ? () => {
          finish(true);
        }
      : undefined;
  }

  private _observe(
    transaction: IDBTransaction,
    finish: (outcome: 'complete' | 'abort') => void,
  ): void {
    let finished = false;
    const observe = (outcome: 'complete' | 'abort'): void => {
      transaction.addEventListener(outcome, (event) => {
        if (finished || event.target !== transaction) return;
        // An event without native trust still requires terminal IDB state.
        if (!event.isTrusted && !hasFinished(transaction)) return;
        finished = true;
        finish(outcome);
      });
    };
    observe('complete');
    observe('abort');
  }

  private _openDatabase(binding: JournalProfileBindingV1): Promise<IDBDatabase | null> {
    return new Promise<IDBDatabase | null>((resolve) => {
      const request = indexedDB.open(DB, 1);
      let blocked = false;
      request.onblocked = () => {
        blocked = true;
        resolve(null);
      };
      request.onupgradeneeded = () => {
        const upgrade = request.transaction;
        if (!upgrade) return;
        const generation = this._generation(binding);
        const settle = !blocked && generation ? this._reserve(generation) : undefined;
        if (!settle) {
          upgrade.abort();
          return;
        }
        this._observe(upgrade, settle);
        request.result.createObjectStore(STORE);
      };
      request.onsuccess = () => {
        const db = request.result;
        if (
          !blocked &&
          this._generation(binding) &&
          db.objectStoreNames.contains(STORE)
        ) {
          const opening = this._connection;
          const invalidate = (): void => {
            if (this._connection === opening) this.close();
          };
          db.onclose = invalidate;
          db.onversionchange = invalidate;
          resolve(db);
        } else {
          db.close();
          resolve(null);
        }
      };
      request.onerror = () => {
        resolve(null);
      };
    }).catch(() => null);
  }
}
