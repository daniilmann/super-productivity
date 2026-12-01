import { WebJournalProfile } from './web-journal-profile';
import {
  JournalArea,
  openJournalAreaStore,
  readJournalArea,
  writeJournalArea,
} from './web-journal-profile-store';

const GENERATION = 'original-generation';
const AREA: JournalArea = {
  id: 'synthetic-append-area',
  clean: false,
  endpoint: 'https://journal.invalid',
  subject: 1,
  phase: 'active',
};

describe('web journal append reservations', () => {
  let profile: WebJournalProfile;
  let db: Awaited<ReturnType<typeof openJournalAreaStore>>;
  let save: Parameters<WebJournalProfile['save']>[0];

  beforeEach(async () => {
    db = await openJournalAreaStore();
    await writeJournalArea(db, AREA);
    profile = new WebJournalProfile();
    // Start from an already admitted synthetic area. These transitions only use local storage.
    profile['_db'] = db;
    profile['_area'] = AREA;
    profile['_owner'].next(true);
    profile['_admission'].next({
      status: 'ready',
      areaId: AREA.id,
      generation: GENERATION,
    });
    save = {
      drain: jasmine.createSpy('drain').and.resolveTo(true),
      prepare: jasmine.createSpy('prepare'),
      stage: jasmine.createSpy('stage'),
      savePublicAndOrdinary: jasmine.createSpy('publish settings').and.resolveTo(),
      restore: jasmine.createSpy('restore'),
    };
  });

  afterEach(async () => {
    try {
      await db.delete('profile', 'area');
    } finally {
      db.close();
    }
  });

  it('closes admission, waits for the append and then requires proof before Save', async () => {
    let finish!: (proven: boolean) => void;
    const settled = new Promise<boolean>((resolve) => (finish = resolve));
    const reconcile: Parameters<WebJournalProfile['reserveLocalAppend']>[2] = async (
      stillOldArea,
    ) => {
      expect(stillOldArea()).toBeTrue();
      expect(profile.captureGeneration).toBeUndefined();
      expect(await readJournalArea(db)).toEqual(AREA);
      return true;
    };
    const prove = jasmine
      .createSpy<typeof reconcile>('old area proof')
      .and.callFake(reconcile);
    expect(profile.reserveLocalAppend(GENERATION, settled, prove)).toBeTrue();
    const saving = profile.save(save);
    expect(profile.captureGeneration).toBeUndefined();
    expect(await readJournalArea(db)).toEqual(AREA);
    expect(prove).not.toHaveBeenCalled();
    expect(save.drain).not.toHaveBeenCalled();
    finish(false);
    expect(await saving).toBeTrue();
    expect(prove).toHaveBeenCalledTimes(1);
    expect(save.savePublicAndOrdinary).toHaveBeenCalledTimes(1);
  });

  it('keeps an unresolved reservation through failed Save and resume until proven', async () => {
    const prove = jasmine
      .createSpy<Parameters<WebJournalProfile['reserveLocalAppend']>[2]>('old area proof')
      .and.resolveTo(false);
    const settled = Promise.reject(new Error('Append completion unavailable'));
    expect(profile.reserveLocalAppend(GENERATION, settled, prove)).toBeTrue();
    const loadCredential = jasmine.createSpy('load credential').and.resolveTo(null);
    expect(await profile.save(save)).toBeFalse();
    await profile.resume(loadCredential, save.restore);
    expect(prove).toHaveBeenCalledTimes(2);
    expect(loadCredential).not.toHaveBeenCalled();
    expect(save.drain).not.toHaveBeenCalled();
    expect(save.savePublicAndOrdinary).not.toHaveBeenCalled();
    expect(await readJournalArea(db)).toEqual(AREA);
    expect(profile.canExchange).toBeFalse();

    prove.and.resolveTo(true);
    await profile.resume(loadCredential, save.restore);
    expect(prove).toHaveBeenCalledTimes(3);
    expect(loadCredential).toHaveBeenCalledTimes(1);
    expect((await readJournalArea(db))?.phase).toBe('paused');
  });
});
