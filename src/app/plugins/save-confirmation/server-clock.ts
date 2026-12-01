import { DOCUMENT, inject, Injectable } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { distinctUntilChanged, fromEvent, map, merge, skip, startWith } from 'rxjs';
import { IS_ELECTRON } from '../../app.constants';
import { ipcResume$, ipcSuspend$ } from '../../core/ipc-events';
import {
  UtcInterval,
  WeeklyClock,
} from '../../features/tasks/weekly-planning/weekly-clock';

@Injectable({ providedIn: 'root' })
export class ServerClock {
  private _correction = 0;
  private readonly _weeklyClock = new WeeklyClock({
    wallNow: () => Date.now(),
    monotonicNow: () => performance.now(),
  });

  constructor() {
    const document = inject(DOCUMENT);
    const lifecycleChanges$ = IS_ELECTRON
      ? merge(ipcSuspend$, ipcResume$)
      : fromEvent(document, 'visibilitychange').pipe(
          map(() => document.visibilityState),
          startWith(document.visibilityState),
          distinctUntilChanged(),
          skip(1),
        );
    lifecycleChanges$.pipe(takeUntilDestroyed()).subscribe(() => {
      this._weeklyClock.invalidate();
    });
  }

  get correction(): number {
    return this._correction;
  }

  startMeasurement(): object {
    return this._weeklyClock.startMeasurement();
  }

  observe(serverTime: number | undefined, started?: object): void {
    if (serverTime !== undefined && Number.isFinite(serverTime)) {
      this._correction = serverTime - Date.now();
    }
    if (started !== undefined) {
      this._weeklyClock.observe(serverTime, started);
    }
  }

  nowInterval(): UtcInterval | undefined {
    return this._weeklyClock.nowInterval();
  }
}
