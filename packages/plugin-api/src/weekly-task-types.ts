export interface WeeklyTaskOverviewQuery {
  readonly restoreTaskId?: string;
}

export interface WeeklyPluginMethods {
  getWeeklyTaskOverview(query?: WeeklyTaskOverviewQuery): Promise<WeeklyTaskOverview>;
}

export type WeeklyTaskOverviewState = 'backlog' | 'planned' | 'closed' | 'cancelled';
export type WeeklyTaskOverviewAction =
  | 'plan'
  | 'unplan'
  | 'close'
  | 'cancel'
  | 'reopen'
  | 'setReturnReason'
  | 'setPriority';

export type WeeklyTaskTimeStatus = 'confirmed' | 'localEstimate' | 'crossesWeekBoundary';

export interface WeeklyTaskOverviewWeek {
  readonly startUtc: number;
  readonly endUtc: number;
  readonly endDate: string;
  readonly zone: string;
}

export type WeeklyTaskOverviewRestriction =
  | 'writeDisabled'
  | 'incompleteSnapshot'
  | 'uncertainTime'
  | 'unsupportedFormat';

export type WeeklyTaskWriteAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly reason: WeeklyTaskOverviewRestriction };

export interface WeeklyTaskReason {
  readonly transitionId: string;
  readonly reason: string;
}

export interface WeeklyTaskReturn {
  readonly assignmentId: string;
  readonly endDate: string;
  readonly endUtc: number;
  readonly zone: string;
  readonly certainty: 'confirmed' | 'provisional';
  readonly reason?: string;
}

export interface WeeklyTaskOverviewRow {
  readonly taskId: string;
  readonly source: 'active' | 'archive';
  readonly state: WeeklyTaskOverviewState;
  readonly deadlineDay: string | null;
  readonly deadlineWithTime: number | null;
  readonly priority: 1 | 2 | 3 | null;
  readonly cancellation: WeeklyTaskReason | null;
  readonly lastReturn: WeeklyTaskReturn | null;
  readonly lastAdjustment: WeeklyTaskReason | null;
  readonly lifecycleToken: string;
  readonly priorityToken: string;
  readonly writeAvailability: WeeklyTaskWriteAvailability;
  readonly availableActions: readonly WeeklyTaskOverviewAction[];
}

export interface WeeklyTaskRestoreParticipant {
  readonly taskId: string;
  readonly parentId: string | null;
  readonly state: WeeklyTaskOverviewState;
  readonly lastReturn: WeeklyTaskReturn | null;
  readonly active: 'set' | 'keep';
  readonly young: 'remove' | 'keep';
  readonly old: 'remove' | 'keep';
}

export type WeeklyTaskRestorePreview =
  | {
      readonly ok: true;
      readonly value: {
        readonly rootId: string;
        readonly participantIds: readonly string[];
        readonly participants: readonly WeeklyTaskRestoreParticipant[];
        readonly token: string;
      };
    }
  | {
      readonly ok: false;
      readonly error:
        | 'missingTask'
        | 'incompleteSnapshot'
        | 'ambiguousRestore'
        | 'uncertainTime'
        | 'unsupportedFormat';
    };

export interface WeeklyTaskOverview {
  readonly version: 1;
  readonly week: WeeklyTaskOverviewWeek;
  readonly timeStatus: WeeklyTaskTimeStatus;
  readonly completeness: Readonly<Record<'active' | 'young' | 'old', boolean>>;
  readonly writeAvailability: WeeklyTaskWriteAvailability;
  readonly rows: readonly WeeklyTaskOverviewRow[];
  readonly restorePreview?: WeeklyTaskRestorePreview;
}
