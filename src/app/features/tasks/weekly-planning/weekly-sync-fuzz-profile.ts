import { TabSeqFrontierService } from '../../../op-log/persistence/tab-seq-frontier.service';
import { WeeklyOpsFreshness } from '../../../op-log/persistence/weekly-ops-freshness.service';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { WeeklyClock } from './weekly-clock';

export const weeklyDeviceFields = [
  [
    TabSeqFrontierService,
    ['_frontier', '_hasForeignWrites', '_baselineSeq', '_baselineRevision'],
  ],
  [WeeklyOpsFreshness, ['_imports', '_hydrations', '_installed', '_installUncertain']],
  [ServerClock, ['_correction', '_weeklyClock']],
] as const;

export const freshDeviceField = (value: unknown): unknown =>
  value instanceof WeeklyClock
    ? new WeeklyClock({ wallNow: Date.now, monotonicNow: () => performance.now() })
    : structuredClone(value);
