import { StartupRestoreNotEmptyError } from '../../op-log/backup/empty-startup-journal';
import { JournalArea, readJournalArea } from './web-journal-profile-store';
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
  it('restores the persisted area and admission only for the expected pre-commit refusal', async () => {
    const profile = new WebJournalProfile();
    const area = {
      id: 'area',
      clean: false,
      endpoint: 'https://example.test',
      subject: 1,
      phase: 'active',
    } as const;
    let stored: JournalArea = area;
    const db = {
      transaction: () => ({
        store: {
          put: (value: JournalArea, key: 'area'): Promise<'area'> => {
            stored = structuredClone(value);
            return Promise.resolve(key);
          },
        },
        done: Promise.resolve(),
      }),
      get: (): Promise<JournalArea> => Promise.resolve(stored),
    };
    profile['_db'] = db as never;
    profile['_area'] = area;
    profile['_owner'].next(true);
    profile['_admission'].next({
      status: 'ready',
      areaId: area.id,
      generation: 'generation',
    });
    const run = <T>(operation: () => Promise<T>): Promise<T> => operation();
    await expectAsync(
      profile.replaceState(
        'restore',
        () => Promise.reject(new StartupRestoreNotEmptyError()),
        run,
        false,
      ),
    ).toBeRejectedWithError(StartupRestoreNotEmptyError);
    expect(await readJournalArea(db as never)).toEqual(area);
    expect(profile.canExchange).toBeTrue();
    expect(profile.isTransitioning).toBeFalse();

    const restarted = new WebJournalProfile();
    restarted['_area'] = await readJournalArea(db as never);
    restarted['_owner'].next(true);
    expect(restarted.canReview).toBeFalse();
    expect(restarted['_area']).toEqual(area);
  });

  it('keeps admission closed for a destructive failure or a replaced attempt', async () => {
    for (const stale of [false, true]) {
      const profile = new WebJournalProfile();
      const area = {
        id: 'area',
        clean: false,
        endpoint: null,
        subject: null,
        phase: 'paused',
      } as const;
      profile['_area'] = area;
      profile['_owner'].next(true);
      profile['_admission'].next({ status: 'ready', areaId: area.id, generation: 'old' });
      profile['_db'] = {
        transaction: () => ({
          store: { put: (_value: JournalArea, key: 'area') => Promise.resolve(key) },
          done: Promise.resolve(),
        }),
      } as never;
      const operation = (): Promise<void> => {
        if (stale) profile['_attempt']++;
        return Promise.reject(
          stale ? new StartupRestoreNotEmptyError() : new Error('destructive failure'),
        );
      };
      await expectAsync(
        profile.replaceState('restore', operation, (run) => run(), false),
      ).toBeRejected();
      expect(profile.canExchange).toBeFalse();
      expect(profile['_area'].replacement).toBe('restore');
    }
  });
});
