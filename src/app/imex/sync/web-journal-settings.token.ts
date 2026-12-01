import { InjectionToken } from '@angular/core';
import type { WebJournalSettingsService } from './web-journal-settings.service';

export const WEB_JOURNAL_SETTINGS = new InjectionToken<
  Pick<WebJournalSettingsService, 'save'>
>('web journal settings');
