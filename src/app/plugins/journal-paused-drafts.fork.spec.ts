import { TestBed } from '@angular/core/testing';
import { WEB_JOURNAL_PROFILE, WebJournalProfile } from '../imex/sync/web-journal-profile';
import {
  openJournalAreaStore,
  writeJournalArea,
} from '../imex/sync/web-journal-profile-store';
import type {
  JournalDraftGrantV1,
  JournalDraftOperationV1,
  JournalDraftReportV1,
  JournalProfileBindingV1,
} from '../../../packages/plugin-api/src/journal-profile';
import { uuidv7 } from '../util/uuid-v7';
import { JournalPluginRuntime } from './journal-plugin-runtime';
import { JournalProfileAdapter } from './journal-profile-adapter';
import { JOURNAL_PLUGIN_ID } from './journal-profile-value';

const openEditor = (): ReturnType<JournalPluginRuntime['register']> => {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  const doc = frame.contentDocument;
  if (!doc) {
    frame.remove();
    throw new Error('Expected the editor document');
  }
  const documentBinding = crypto.randomUUID();
  doc.documentElement.setAttribute('data-sp-save-document', documentBinding);
  const registration = TestBed.inject(JournalPluginRuntime).register({
    frame,
    document: doc,
    documentBinding,
    bridgeGeneration: 1,
    isMounted: () => frame.isConnected,
    instance: {
      manifest: {
        id: JOURNAL_PLUGIN_ID,
        name: 'Local journal drafts',
        manifestVersion: 1,
        version: '1.0.0',
        minSupVersion: '1.0.0',
        iFrame: true,
        hooks: [],
        permissions: [],
      },
      loaded: true,
      isEnabled: true,
    },
    triggerSync: jasmine.createSpy('trigger sync'),
  });
  return {
    ...registration,
    close: () => {
      registration.close();
      frame.remove();
    },
  };
};

interface DraftGrant {
  binding: JournalProfileBindingV1;
  grant: JournalDraftGrantV1;
  consume(): IDBTransaction;
}

const reserveDraft = async (
  { api }: ReturnType<typeof openEditor>,
  operation: JournalDraftOperationV1,
): Promise<DraftGrant> => {
  const capability = await api.getJournalProfileCapability();
  if (capability.state !== 'ready') throw new Error('Expected an owned draft area');
  expect(capability.sync).toBe('paused');
  const { binding } = capability;
  const connection = await api.openJournalDraftConnection(binding);
  if (!connection) throw new Error('Expected a draft connection');
  const grant = await api.reserveJournalDraftGrant(binding, connection, operation);
  if (!grant) throw new Error('Expected a draft grant');
  return {
    binding,
    grant,
    consume: (): IDBTransaction => {
      const tx = api.consumeJournalDraftGrant(binding, grant);
      if (!tx) throw new Error('Expected a draft transaction');
      return tx;
    },
  };
};

const waitForOutcome = (tx: IDBTransaction): Promise<JournalDraftReportV1> =>
  new Promise((resolve) => {
    for (const outcome of ['complete', 'abort'] as const) {
      tx.addEventListener(
        outcome,
        () => {
          resolve(outcome);
        },
        { once: true },
      );
    }
  });

describe('journal drafts in a paused local area', () => {
  const checkDraftAcrossPause = async (outcome: 'complete' | 'abort'): Promise<void> => {
    const profile = new WebJournalProfile();
    const db = await openJournalAreaStore();
    const previous = await db.get('profile', 'area');
    spyOn(navigator.locks, 'request').and.callFake(
      <T>(
        name: string,
        options: LockOptions | LockGrantedCallback<T>,
        callback?: LockGrantedCallback<T>,
      ) => {
        const grant = typeof options === 'function' ? options : callback;
        if (!grant) throw new Error('Expected a journal lock callback');
        return Promise.resolve(grant({ name, mode: 'exclusive' }));
      },
    );
    let original: ReturnType<typeof openEditor> | undefined;
    let reopened: ReturnType<typeof openEditor> | undefined;
    try {
      await writeJournalArea(db, {
        id: crypto.randomUUID(),
        clean: true,
        endpoint: null,
        subject: null,
        phase: 'paused',
      });
      await profile.start();
      TestBed.configureTestingModule({
        providers: [
          { provide: WEB_JOURNAL_PROFILE, useValue: profile },
          {
            provide: JournalProfileAdapter,
            useValue: jasmine.createSpyObj<JournalProfileAdapter>('adapter', [
              'createCapture',
            ]),
          },
        ],
      });

      const key = 'journal-entry:' + uuidv7();
      const draft = {
        fields: { text: 'Local draft' },
        baseVer: 'absent',
        at: 1,
        intentId: uuidv7(),
      };
      original = openEditor();
      expect(profile.canExchange).toBeFalse();
      expect(original.forward()).toBeUndefined();
      const write = await reserveDraft(original, { kind: 'write', key });
      const tx = write.consume();
      let observed: JournalDraftReportV1 | undefined;
      const finished = waitForOutcome(tx).then((result) => {
        observed = result;
        return result;
      });
      tx.objectStore('drafts').put(draft, key);

      let resumeSave!: (idle: boolean) => void;
      const barrier = new Promise<boolean>((resolve) => {
        resumeSave = resolve;
      });
      const drain = jasmine.createSpy('ordinary settings save').and.callFake(() => {
        expect(observed).toBe(outcome);
        return barrier;
      });
      const paused = profile.save({
        drain,
        prepare: jasmine.createSpy('prepare'),
        stage: jasmine.createSpy('stage'),
        savePublicAndOrdinary: jasmine.createSpy('publish settings').and.resolveTo(),
        restore: jasmine.createSpy('restore'),
      });
      expect(await original.api.getJournalProfileCapability()).toEqual({
        version: 1,
        state: 'closed',
        reason: 'scope',
      });
      expect(drain).not.toHaveBeenCalled();

      const { api } = original;
      const { binding, grant } = write;
      expect(await api.releaseJournalDraftGrant(binding, grant)).toBe('pending');
      expect(await api.reportJournalDraftGrant(binding, grant, outcome)).toBe('pending');
      if (outcome === 'abort') tx.abort();
      expect(await finished).toBe(outcome);
      expect(await api.releaseJournalDraftGrant(binding, grant)).toBe('settled');
      expect(await api.reportJournalDraftGrant(binding, grant, outcome)).toBe('settled');

      resumeSave(true);
      expect(await paused).toBeTrue();
      expect(drain).toHaveBeenCalledTimes(1);
      expect(profile.canExchange).toBeFalse();
      expect(await api.releaseJournalDraftGrant(binding, grant)).toBe('unknown');
      expect(await api.reportJournalDraftGrant(binding, grant, outcome)).toBe('unknown');
      original.close();
      reopened = openEditor();
      const read = await reserveDraft(reopened, { kind: 'read', key });
      expect(read.binding).not.toBe(write.binding);
      const readTx = read.consume();
      const result: IDBRequest<unknown> = readTx.objectStore('drafts').get(key);
      expect(await waitForOutcome(readTx)).toBe('complete');
      expect(result.result).toEqual(outcome === 'complete' ? draft : undefined);
      expect(
        await reopened.api.reportJournalDraftGrant(read.binding, read.grant, 'complete'),
      ).toBe('settled');
    } finally {
      original?.close();
      reopened?.close();
      profile['_db']?.close();
      if (previous) await writeJournalArea(db, previous);
      else await db.delete('profile', 'area');
      db.close();
    }
  };

  it('settles a completed draft during an ordinary pause and reopens its value', () =>
    checkDraftAcrossPause('complete'));

  it('settles an aborted draft during an ordinary pause without restoring its value', () =>
    checkDraftAcrossPause('abort'));
});
