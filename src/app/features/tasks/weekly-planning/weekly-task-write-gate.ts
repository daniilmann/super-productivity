import { InjectionToken } from '@angular/core';

export const WEEKLY_TASK_WRITE_ENABLED = new InjectionToken<boolean>(
  'WEEKLY_TASK_WRITE_ENABLED',
  {
    providedIn: 'root',
    factory: () => false,
  },
);
