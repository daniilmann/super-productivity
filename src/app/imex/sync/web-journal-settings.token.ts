import { inject, InjectionToken, type Signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { EMPTY } from 'rxjs';
import type { JournalProfileReview } from './journal-profile-review';
import type { WebJournalSettingsService } from './web-journal-settings.service';
export type { JournalProfileReview as JournalReview } from './journal-profile-review';

export const WEB_JOURNAL_SETTINGS = new InjectionToken<
  Pick<WebJournalSettingsService, 'save' | 'review$'>
>('web journal settings');

export const journalProfileReviewSignal = (): Signal<JournalProfileReview | undefined> =>
  toSignal(inject(WEB_JOURNAL_SETTINGS, { optional: true })?.review$ ?? EMPTY);
