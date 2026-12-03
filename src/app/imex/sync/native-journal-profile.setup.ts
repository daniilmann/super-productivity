import type { ApplicationConfig } from '@angular/core';
import { WebJournalProfile } from './web-journal-profile';

export const nativeJournalProfileProviders = async (): Promise<
  ApplicationConfig['providers']
> => {
  try {
    if (!(await window.ea.getJournalProfileOwnership?.())) return [];
    const profile = new WebJournalProfile();
    await profile.start();
    const { journalSettingsProviders } = await import('./web-journal-settings.service');
    return journalSettingsProviders(profile);
  } catch {
    return [];
  }
};
