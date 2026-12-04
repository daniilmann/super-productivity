import { WebJournalProfile } from './web-journal-profile';

describe('legacy restore transition admission', () => {
  it('runs once after the current transition and refuses a replaced attempt', async () => {
    const profile = new WebJournalProfile();
    profile['_owner'].next(true);
    profile['_transitioning'].next(true);
    const run = jasmine.createSpy('run').and.resolveTo(true);
    const first = profile.afterCurrentTransition(run);
    profile['_transitioning'].next(false);
    expect(await first).toBeTrue();
    expect(run).toHaveBeenCalledTimes(1);
    profile['_transitioning'].next(true);
    const stale = profile.afterCurrentTransition(run);
    profile['_attempt']++;
    profile['_transitioning'].next(false);
    expect(await stale).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
  });
});
