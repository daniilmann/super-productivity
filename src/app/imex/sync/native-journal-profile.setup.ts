import type { ApplicationConfig } from '@angular/core';
import { NATIVE_JOURNAL_PROFILE, WebJournalProfile } from './web-journal-profile';

export const nativeJournalProfileProviders = async (): Promise<
  ApplicationConfig['providers']
> => {
  try {
    if (!(await window.ea.getJournalProfileOwnership?.())) return [];
    const profile = new WebJournalProfile();
    await profile.start();
    return [{ provide: NATIVE_JOURNAL_PROFILE, useValue: profile }];
  } catch {
    return [];
  }
};
