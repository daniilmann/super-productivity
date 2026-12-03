import type {
  AssistantAttemptPlan,
  AssistantAttemptStatus,
  AssistantOperationRef,
  AssistantPreparedPair,
} from '../../src/app/op-log/persistence/assistant-journal.types';
import type { KrReadAuthorityCapture } from '../../src/app/plugins/assistant-kr-readback-ports';
import type { KrM7Observation } from './kr-evidence-protocol';
import type { KrCapturePreload } from './kr-capture-protocol';
import type { KrRecord } from './kr-document';
import type {
  AssistantMeasurementScope,
  AssistantMeasurementSnapshot,
} from './measurement-package';

export const KR_HOST_REQUEST = 'assistant-kr-host:request';
export const KR_HOST_REPLY = 'assistant-kr-host:reply';

export interface KrLine extends AssistantMeasurementScope {
  readonly httpsOrigin: string;
  readonly accountId: string;
}

export interface KrExactLink extends AssistantOperationRef {
  readonly wrapper: string;
  readonly seq: number;
}

export interface KrLinks {
  readonly clientId: string;
  readonly schemaVersion: number;
  readonly proofId: string;
  readonly offered: KrExactLink;
  readonly decision: KrExactLink;
}

export interface KrTarget {
  readonly krRef: string;
  readonly snapshot: AssistantMeasurementSnapshot;
}

/** Selection generation within one owner-bound host document. */
export interface KrWriteScope {
  readonly krRef: string;
  readonly selectionGeneration: number;
}

export interface KrAppend {
  readonly insert: KrRecord;
  readonly parents: readonly KrRecord[];
  readonly target?: KrTarget;
  readonly scope?: KrWriteScope;
}

/** The prepared decision's v7 version also identifies its local operation. */
export interface KrDecisionExpectation {
  readonly proposalId: string;
  readonly target: KrTarget;
  readonly offered: KrRecord;
  readonly decision: KrRecord;
  readonly previousDecision?: KrRecord;
}

export type KrDecisionResult = 'rejected' | 'deferred' | 'unknown';

type KrWireOperation = Omit<AssistantPreparedPair['fact'], 'actionType' | 'opType'> & {
  actionType: `${AssistantPreparedPair['fact']['actionType']}`;
  opType: `${AssistantPreparedPair['fact']['opType']}`;
};
export type KrWirePair = {
  readonly fact: KrWireOperation;
  readonly outcome: KrWireOperation;
};

export type KrHostBegin =
  | AssistantAttemptStatus
  | {
      readonly state: 'begin';
      readonly attemptId: string;
    };

/**
 * A local commit remains the same attempt. An optional confirmation is only
 * issued by the originating host after a current, complete readback.
 */
export type KrHostStatus = AssistantAttemptStatus & {
  readonly confirmation?: {
    readonly state: 'saved';
    readonly serverSeq: number;
    readonly valueSha256: string;
  };
};

export interface KrRecoveryAttempt {
  readonly proposalId: string;
  readonly attemptId: string;
  readonly offered: KrRecord;
  readonly decision: KrRecord;
}

export interface KrHostOperations {
  open: [{ line: KrLine; authority?: KrReadAuthorityCapture }, boolean];
  openRead: [{ line: KrLine; authority: KrReadAuthorityCapture }, boolean];
  readRevision: [unknown, string];
  confirmRead: [
    { attemptId: string },
    { state: 'saved'; serverSeq: number; valueSha256: string },
  ];
  checkPairing: [{ authority: KrReadAuthorityCapture }, boolean];
  isCurrent: [unknown, boolean];
  observe: [unknown, KrM7Observation];
  checkObservation: [{ observationId: string }, boolean];
  snapshot: [{ krRef: string }, AssistantMeasurementSnapshot];
  journal: [{ proposalId: string }, readonly KrRecord[]];
  recoveryCandidates: [{ krRef: string }, { id: string; proposalIds: readonly string[] }];
  recover: [
    {
      id: string;
      target: KrTarget;
      attempts: readonly KrRecoveryAttempt[];
    },
    readonly AssistantAttemptStatus[],
  ];
  append: [{ append: KrAppend }, boolean];
  authorizeKrWrite: [{ scope: KrWriteScope }, boolean];
  revokeKrWrite: [{ scope: KrWriteScope }, boolean];
  appendDecision: [
    { scope: KrWriteScope; expected: KrDecisionExpectation },
    KrDecisionResult,
  ];
  readDecision: [{ expected: KrDecisionExpectation }, KrDecisionResult];
  links: [
    { offered: KrRecord; decision: KrRecord; target: KrTarget; scope?: KrWriteScope },
    KrLinks,
  ];
  begin: [{ plan: AssistantAttemptPlan; proofId: string }, KrHostBegin];
  commit: [{ attemptId: string; pair: KrWirePair }, AssistantAttemptStatus];
  refuse: [{ attemptId: string }, AssistantAttemptStatus];
  status: [{ attemptId: string }, KrHostStatus];
}

export type KrHostOperation = keyof KrHostOperations;
export type KrHostCommand =
  | {
      [K in KrHostOperation]: { operation: K } & KrHostOperations[K][0];
    }[KrHostOperation]
  | { operation: 'close' | 'closeRead' };
export interface KrHostEnvelope {
  readonly documentId: string;
  readonly requestId: string;
  readonly deadline: number;
  readonly command: KrHostCommand;
}

export interface KrHostPreload {
  readonly capture?: KrCapturePreload;
  connect(
    handler: (
      request: KrHostEnvelope,
      publishStatus?: (value: KrHostStatus) => void,
    ) => Promise<unknown>,
  ): void;
}
