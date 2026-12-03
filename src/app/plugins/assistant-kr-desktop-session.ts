import type { KrLine } from '../../../electron/assistant-exchange/kr-host-protocol';
import type { AssistantAttemptPlan } from '../op-log/persistence/assistant-journal.types';
import type { AssistantCommitOwner } from './assistant-commit-host.service';
import type { createKrEvidenceHost } from './assistant-kr-evidence-host';
import type { KrLinkEvidence } from './assistant-kr-link-proof.service';
import type { KrReadAuthorityPort } from './assistant-kr-readback-ports';
import type { createKrRecoveryReader } from './assistant-kr-recovery';
import type { createKrWriteAuthority } from './assistant-kr-session-authority';

export interface DesktopSession {
  readonly id: string;
  readonly line: KrLine;
  readonly authority: KrReadAuthorityPort;
  readonly write: ReturnType<typeof createKrWriteAuthority>;
  readonly proofs: Map<string, Admission>;
  readonly attempts: Map<string, ActiveAttempt>;
  readonly claimed: Set<string>;
  readonly recovery: ReturnType<typeof createKrRecoveryReader>;
  readonly evidence: ReturnType<typeof createKrEvidenceHost>;
  isCurrent(): boolean;
}

export interface Admission {
  readonly deadline: number;
  readonly exact: ReadonlyMap<string, string | undefined>;
  readonly evidence: KrLinkEvidence;
  readonly permitsWrite: () => boolean;
}

export interface ActiveAttempt {
  readonly admission: Admission;
  readonly plan: AssistantAttemptPlan;
  readonly owner: AssistantCommitOwner;
}
