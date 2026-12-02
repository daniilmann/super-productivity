import { ActionType, Operation, OpType } from '../core/operation.types';

export interface AssistantOperationRef {
  readonly opId: string;
  readonly entityId: string;
}

export interface AssistantAttemptPlan {
  readonly lineId: string;
  readonly proposalId: string;
  readonly attemptId: string;
  readonly clientId: string;
  readonly profileId: string;
  readonly generation: number;
  /** Bound by the KR host when issuing the durable attempt. */
  readonly httpsOrigin?: string;
  readonly accountId?: string;
  readonly executorId: string;
  readonly consentAtUtc: string;
  readonly consentDigest: string;
  readonly offered: AssistantOperationRef;
  readonly decision: AssistantOperationRef;
  readonly fact: AssistantOperationRef;
  readonly outcome: AssistantOperationRef;
}

export interface AssistantPluginOperation extends Readonly<Operation> {
  readonly actionType: ActionType.PLUGIN_UPSERT_USER_DATA;
  readonly opType: OpType.Update;
  readonly entityType: 'PLUGIN_USER_DATA';
  readonly entityId: string;
  readonly payload: {
    readonly actionPayload: {
      readonly pluginUserData: { readonly id: string; readonly data: string };
    };
    readonly entityChanges: [];
  };
}

export interface AssistantPreparedPair {
  readonly fact: AssistantPluginOperation;
  readonly outcome: AssistantPluginOperation;
}

export interface AssistantCommittedRef extends AssistantOperationRef {
  readonly seq: number;
}

export interface AssistantCommittedOutcome {
  readonly state: 'committed';
  readonly attemptId: string;
  readonly fact: AssistantCommittedRef;
  readonly outcome: AssistantCommittedRef;
}

export type AssistantAttemptStatus =
  | AssistantCommittedOutcome
  | { readonly state: 'failed' | 'unknown'; readonly attemptId: string };

export type AssistantCommitAdmission = 'admitted' | 'refused' | 'unknown';

export const unknownAssistantAttempt = (attemptId: string): AssistantAttemptStatus => ({
  state: 'unknown',
  attemptId,
});

export type AssistantAttemptScope = Pick<
  AssistantAttemptPlan,
  'lineId' | 'profileId' | 'generation' | 'httpsOrigin' | 'accountId'
>;

export interface AssistantAttemptRecovery {
  readonly scope: Required<AssistantAttemptScope>;
  readonly proposalId: string;
  readonly attemptId: string;
  readonly offered: { readonly entityId: string; readonly wrapper: string };
  readonly decision: { readonly entityId: string; readonly wrapper: string };
  readonly fact?: AssistantAttemptRecovery['offered'];
  readonly outcome?: AssistantAttemptRecovery['offered'];
}
