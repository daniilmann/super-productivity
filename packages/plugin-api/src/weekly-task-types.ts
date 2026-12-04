export interface WeeklyTaskOverviewQuery {
  readonly restoreTaskId?: string;
}

export interface WeeklyPluginMethods {
  getWeeklyTaskOverview(query?: WeeklyTaskOverviewQuery): Promise<WeeklyTaskOverview>;
  applyWeeklyTaskCommand(command: WeeklyTaskCommand): Promise<AcceptedRef>;
  getWeeklyTaskSaveState(ref: AcceptedRef['ref']): Promise<WeeklyTaskSaveState>;
  sendWeeklyTaskIntent?: WeeklyIframeMethods['sendWeeklyTaskIntent'];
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

interface WeeklyTaskCommandBase {
  readonly version: 1;
  readonly taskId: string;
  readonly requestId: string;
  readonly expectedToken: string;
}

export type WeeklyTaskCommand = WeeklyTaskCommandBase &
  (
    | { readonly kind: 'plan'; readonly week: WeeklyTaskOverviewWeek }
    | { readonly kind: 'unplan' | 'cancel'; readonly reason: string }
    | { readonly kind: 'close' }
    | { readonly kind: 'reopen'; readonly restoreToken?: string }
    | {
        readonly kind: 'setReturnReason';
        readonly assignmentId: WeeklyTaskReturn['assignmentId'];
        readonly reason: string;
      }
    | {
        readonly kind: 'setPriority';
        readonly priority: WeeklyTaskOverviewRow['priority'];
        readonly expectedPriorityToken: string;
      }
  );

export interface AcceptedRef {
  readonly state: 'accepted';
  readonly ref: { readonly opId: string; readonly resultId: string };
}

export interface WeeklyIntentRequest {
  readonly mode: 'submit' | 'reconcile';
  readonly intent: WeeklyTaskCommand;
}

export type WeeklyIntentReply = AcceptedRef | { readonly state: 'unknown' };
export type WeeklyEnqueue = (run: () => Promise<AcceptedRef>) => Promise<AcceptedRef>;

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

export type WeeklyTaskSaveState = Readonly<{ sync: 'ok' | 'error' | 'offline' }> &
  (
    | Readonly<{ state: 'pending' | 'failed' | 'unknown' | 'superseded' }>
    | Readonly<{ state: 'saved'; savedAt: number; resultId: string }>
  );

export interface WeeklyIframeMethods extends Pick<
  WeeklyPluginMethods,
  'getWeeklyTaskOverview' | 'getWeeklyTaskSaveState'
> {
  sendWeeklyTaskIntent(
    request: WeeklyIntentRequest,
    messageId: string,
  ): Promise<WeeklyIntentReply>;
}

export interface WeeklyMessageContext {
  isCurrent(): boolean;
  runWeeklyIntent(
    request: WeeklyIntentRequest,
    enqueue: WeeklyEnqueue,
  ): Promise<WeeklyIntentReply>;
}

export type WeeklyMessageHandler = (
  message: unknown,
  context?: WeeklyMessageContext,
) => unknown;

export type WeeklySaveCandidate = Extract<WeeklyTaskSaveState, { state: 'saved' }>;

export interface WeeklyDraftSaveMethod {
  applyWeeklyTaskSave: ApplyWeeklyTaskSave;
}

export type ApplyWeeklyTaskSave = (
  candidate: WeeklySaveCandidate,
  attempt: WeeklySaveAttempt,
) => Promise<WeeklySaveApplication>;

export type WeeklySaveAttempt = {
  signal: AbortSignal;
  isCurrent: () => boolean;
  prepare: (signal: AbortSignal) => Promise<WeeklyDraftProbe | null>;
  applySaved: (confirmed: WeeklySaveCandidate) => undefined;
};

export type WeeklyDraftProbe = (
  signal: AbortSignal,
  inspected: (draft: WeeklyDraftInspection) => undefined,
  failed: () => undefined,
) => undefined;

export type WeeklyDraftInspection =
  | { kind: 'absent' }
  | { kind: 'different' }
  | { kind: 'matched'; enqueueDelete: () => boolean };

export type WeeklySaveApplication =
  | { state: 'saved'; draft: 'absent' | 'deleteQueued' }
  | { state: 'superseded' }
  | {
      state: 'unknown';
      reason:
        | 'proof'
        | 'inactive'
        | 'draftChanged'
        | 'storage'
        | 'timeout'
        | 'barrierUnavailable';
    };

export interface SaveState {
  sync: 'ok' | 'error' | 'offline';
  keys: Record<
    string,
    | { state: 'failed' | 'pending' | 'unknown' }
    | { state: 'saved'; savedAt: number; valueSha256: string }
  >;
}

export type PluginMessageHandler = (
  message: unknown,
  context?: WeeklyMessageContext | import('./journal-profile').JournalMessageContextV1,
) => unknown;
export interface PluginForkApi
  extends
    Partial<WeeklyPluginMethods>,
    Partial<import('./journal-profile').JournalExecutorApiV1>,
    Partial<import('./journal-profile').JournalViewApiV1> {}
