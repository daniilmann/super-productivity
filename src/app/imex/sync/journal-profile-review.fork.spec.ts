import type { WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { filter, firstValueFrom } from 'rxjs';
import { createSuperSyncProvider } from '../../op-log/sync-providers/super-sync/super-sync';
import { SuperSyncStatusService } from '../../op-log/sync/super-sync-status.service';
import type { JournalProfileReview } from './journal-profile-review';
import { JournalStateTransitionService } from './journal-state-transition.service';
import {
  BOUND,
  CANDIDATE_PUBLIC,
  PREVIOUS_PRIVATE,
  PREVIOUS_PUBLIC,
  UNBOUND,
  WebJournalSaveFixture,
} from './web-journal-settings.setup.fork.spec';
import { openJournalAreaStore, readJournalArea } from './web-journal-profile-store';
import { WEB_JOURNAL_SETTINGS } from './web-journal-settings.token';

const offeredReview = (): Promise<JournalProfileReview> =>
  firstValueFrom(TestBed.inject(WEB_JOURNAL_SETTINGS).review$.pipe(filter(Boolean)));

describe('saved SuperSync account review', () => {
  let fixture: WebJournalSaveFixture;

  beforeEach(() => {
    fixture = new WebJournalSaveFixture();
  });

  const completeFirstSync = async (): Promise<void> => {
    const status = TestBed.inject(SuperSyncStatusService);
    const confirmed = status.isConfirmedInSync as WritableSignal<boolean>;
    const opened = firstValueFrom(
      fixture.profile.exchangePolicyChanges$.pipe(
        filter(() => !!fixture.profile.captureGeneration),
      ),
    );
    fixture.providers.setSyncStatus('IN_SYNC');
    confirmed.set(true);
    TestBed.tick();
    await opened;
  };

  const observePriorStatusReset = (): jasmine.Spy => {
    const status = TestBed.inject(SuperSyncStatusService);
    const confirmed = status.isConfirmedInSync as WritableSignal<boolean>;
    const reset = jasmine.createSpy('clear prior sync status').and.callFake(() => {
      confirmed.set(false);
    });
    Object.assign(status, { clearScope: reset });
    return reset;
  };

  it('resumes a nonempty profile in place only through the confirmed settings save', async () => {
    await fixture.seed(UNBOUND);
    await createSuperSyncProvider().privateCfg.setComplete(PREVIOUS_PRIVATE);
    await fixture.boot();
    const reset = observePriorStatusReset();
    await fixture.superSync.setLastServerSeq(37);

    expect(
      await fixture.settings.updateSettingsFromForm(PREVIOUS_PUBLIC, true),
    ).toBeFalse();
    const review = await offeredReview();
    expect(review.endpoint).toBe(PREVIOUS_PRIVATE.baseUrl);
    expect(fixture.statusChecks).toEqual([]);
    expect(fixture.profile.canExchange).toBeFalse();
    expect(await fixture.superSync.getLastServerSeq()).toBe(37);

    expect(
      await fixture.settings.updateSettingsFromForm(CANDIDATE_PUBLIC, true, review),
    ).toBeTrue();
    expect(fixture.statusChecks).toEqual(['previous']);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(fixture.profile.canExchange).toBeTrue();
    expect(fixture.profile.captureGeneration).toBeUndefined();
    expect(await fixture.superSync.getLastServerSeq()).toBe(37);
    await completeFirstSync();
    expect(fixture.profile.captureGeneration).toBeDefined();
  });

  it('offers the same review only after an ordinary replacement has finished', async () => {
    await fixture.seed(BOUND);
    await fixture.boot();
    observePriorStatusReset();
    expect(
      await firstValueFrom(TestBed.inject(WEB_JOURNAL_SETTINGS).review$),
    ).toBeUndefined();
    fixture.statusChecks.length = 0;
    await fixture.profile.replaceState(
      'import',
      async () => {
        expect(fixture.profile.canReview).toBeFalse();
        expect(fixture.profile.canExchange).toBeFalse();
        await fixture.superSync.setLastServerSeq(0);
      },
      async (run) => {
        await run();
        expect(fixture.profile.canReview).toBeFalse();
      },
      false,
    );
    const review = await offeredReview();
    expect(fixture.statusChecks).toEqual([]);
    expect(fixture.profile.canExchange).toBeFalse();
    expect(
      await fixture.settings.updateSettingsFromForm(PREVIOUS_PUBLIC, true, review),
    ).toBeTrue();
    expect(fixture.statusChecks).toEqual(['previous']);
    expect(await fixture.superSync.getLastServerSeq()).toBe(0);
    const db = await openJournalAreaStore();
    try {
      expect((await readJournalArea(db))?.replacement).toBeUndefined();
    } finally {
      db.close();
    }
    await completeFirstSync();
  });

  it('uses the bound destination when restoring a saved SuperSync profile', async () => {
    await fixture.seed(BOUND);
    await fixture.boot();
    fixture.statusChecks.length = 0;
    await TestBed.inject(JournalStateTransitionService).run(
      'restore',
      () => fixture.superSync.setLastServerSeq(0),
      true,
    );
    expect(fixture.statusChecks).toEqual([]);
    expect(fixture.profile.canExchange).toBeFalse();
    const db = await openJournalAreaStore();
    try {
      expect((await readJournalArea(db))?.replacementReady).toBeTrue();
    } finally {
      db.close();
    }
    expect((await offeredReview()).endpoint).toBe(PREVIOUS_PRIVATE.baseUrl);
  });
});
