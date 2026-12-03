import { inject, Injectable } from '@angular/core';
import { Store } from '@ngrx/store';
import type { KrRecord } from '../../../electron/assistant-exchange/kr-document';
import type {
  KrAppend,
  KrHostEnvelope,
  KrHostOperations,
  KrHostBegin,
  KrLinks,
  KrHostPreload,
  KrHostStatus,
  KrTarget,
} from '../../../electron/assistant-exchange/kr-host-protocol';
import type {
  AssistantAttemptPlan,
  AssistantAttemptStatus,
} from '../op-log/persistence/assistant-journal.types';
import { CURRENT_SCHEMA_VERSION } from '../op-log/persistence/schema-migration.service';
import { AssistantCommitHostService } from './assistant-commit-host.service';
import { AssistantKrDisplayHost } from './assistant-kr-display-host';
import { checkKrPairing, createKrEvidenceHost } from './assistant-kr-evidence-host';
import { AssistantKrAuthenticatedReadService } from './assistant-kr-authenticated-read.service';
import { AssistantKrJournalHostService } from './assistant-kr-journal-host.service';
import { AssistantKrLinkProofService } from './assistant-kr-link-proof.service';
import { AssistantKrReadbackService } from './assistant-kr-readback.service';
import type {
  ActiveAttempt,
  Admission,
  DesktopSession,
} from './assistant-kr-desktop-session';
import {
  bindKrSessionAuthority,
  createKrWriteAuthority,
} from './assistant-kr-session-authority';
import { PluginUserPersistenceService } from './plugin-user-persistence.service';
import { selectPluginUserDataFeatureState } from './store/plugin-user-data.reducer';

import {
  isLegacyKrAppend,
  localOperation,
  readKrJournal,
  readKrSnapshot,
} from './assistant-kr-journal-projection';

import { createKrRecoveryReader } from './assistant-kr-recovery';

const PREFIX = 'sp-telos:';

@Injectable({ providedIn: 'root' })
export class AssistantKrDesktopHostService {
  private readonly _journal = inject(AssistantKrJournalHostService);
  private readonly _display = inject(AssistantKrDisplayHost);
  private readonly _store = inject(Store);
  private readonly _ordinary = inject(PluginUserPersistenceService);
  private readonly _commit = inject(AssistantCommitHostService);
  private readonly _proof = inject(AssistantKrLinkProofService);
  private readonly _reader = inject(AssistantKrAuthenticatedReadService);
  private readonly _readback = inject(AssistantKrReadbackService);
  private readonly _entities = this._store.selectSignal(selectPluginUserDataFeatureState);
  private _session?: DesktopSession;
  private _opening?: string;

  connect(): void {
    const host = (window as { plannerAssistantKrHost?: KrHostPreload })
      .plannerAssistantKrHost;
    if (host?.capture) this._reader.connectCapture(host.capture);
    host?.connect((request, publishStatus) =>
      this._display.handles(request)
        ? this._display.receive(request)
        : this._receive(request, publishStatus),
    );
  }
  private async _receive(
    { documentId, deadline, command }: KrHostEnvelope,
    publishStatus?: (value: KrHostStatus) => void,
  ): Promise<unknown> {
    if (Date.now() >= deadline) return undefined;
    if (command.operation === 'checkPairing')
      return checkKrPairing(this._reader, command.authority, deadline);
    if (command.operation === 'open') return this._open(documentId, deadline, command);
    if (command.operation === 'close' && this._opening === documentId)
      this._opening = undefined;
    const session = this._session;
    if (!session || session.id !== documentId) return undefined;
    if (command.operation === 'close') {
      this._close();
      return true;
    }
    const isLive = (): boolean =>
      this._session === session && session.isCurrent() && Date.now() < deadline;
    if (!isLive()) return undefined;
    switch (command.operation) {
      case 'isCurrent':
        return true;
      case 'observe':
        return session.evidence.observe(isLive);
      case 'checkObservation':
        return session.evidence.check(command.observationId, isLive);
      case 'snapshot':
        return this._journal.canRead()
          ? readKrSnapshot(
              command.krRef,
              (key) => this._journal.raw(key),
              (exact) => isLive() && this._journal.matches(exact),
            )
          : undefined;
      case 'journal': {
        if (!this._journal.canRead()) return undefined;
        const entities = this._entities();
        return readKrJournal(
          command.proposalId,
          (key) => entities.find(({ id }) => id === PREFIX + key)?.data,
          (exact) => isLive() && this._journal.matches(exact),
        );
      }
      case 'recoveryCandidates':
        return session.recovery.candidates(
          command.krRef,
          () => isLive() && this._journal.canRead(),
        );
      case 'recover':
        return session.recovery.recover(
          command,
          () => isLive() && this._journal.canRead(),
        );
      case 'authorizeKrWrite':
        return session.write.authorize(command.scope);
      case 'revokeKrWrite':
        return session.write.revoke(command.scope);
      case 'append':
        return this._appendLegacy(session, command.append, isLive);
      case 'appendDecision': {
        const { expected, scope } = command;
        const canWrite = (): boolean =>
          isLive() && session.write.permitsScoped(expected.target.krRef, scope);
        return this._journal.appendDecision(
          session.line,
          session.authority,
          expected,
          canWrite,
          isLive,
        );
      }
      case 'readDecision':
        return this._journal.readDecision(
          session.line,
          session.authority,
          command.expected,
          isLive,
        );
      case 'links': {
        const { offered, decision, target, scope } = command;
        const permitsWrite = (): boolean => session.write.permits(target.krRef, scope);
        return this._links(
          session,
          deadline,
          offered,
          decision,
          target,
          isLive,
          permitsWrite,
        );
      }
      case 'begin':
        return this._begin(session, command.proofId, command.plan, isLive);
      case 'commit':
        return this._commitAttempt(session, command, isLive);
      case 'refuse': {
        const attempt = session.attempts.get(command.attemptId);
        if (!attempt) return this._commit.status(command.attemptId, session.line);
        session.attempts.delete(command.attemptId);
        return this._refuse(attempt);
      }
      case 'status':
        return this._readback.status(
          command.attemptId,
          session.line,
          isLive,
          (exact) => this._journal.matches(exact),
          (key) => this._journal.raw(key),
          session.authority,
          publishStatus,
        );
    }
    return undefined;
  }

  private async _open(
    documentId: string,
    deadline: number,
    { line, authority }: KrHostOperations['open'][0],
  ): Promise<boolean> {
    this._close();
    this._opening = documentId;
    const bound = await this._proof.bind(line);
    if (!bound || this._opening !== documentId || Date.now() >= deadline) return false;
    this._opening = undefined;
    const binding = bindKrSessionAuthority(
      line,
      authority,
      () => this._session === session && bound(),
    );
    const session: DesktopSession = {
      id: documentId,
      line,
      ...binding,
      write: createKrWriteAuthority(),
      evidence: createKrEvidenceHost(
        this._reader,
        line,
        binding.authority,
        binding.isCurrent,
      ),
      proofs: new Map(),
      attempts: new Map(),
      claimed: new Set(),
      recovery: createKrRecoveryReader(
        line,
        this._entities,
        (entityId) => this._ordinary.hasPendingWrite(entityId),
        (queries, current) => this._commit.recover(queries, current),
      ),
    };
    this._session = session;
    return true;
  }

  private _close(): void {
    const previous = this._session;
    this._session = undefined;
    for (const attempt of previous?.attempts.values() ?? []) {
      void this._refuse(attempt).catch(() => undefined);
    }
    previous?.attempts.clear();
    previous?.proofs.clear();
  }

  private async _commitAttempt(
    session: DesktopSession,
    command: KrHostOperations['commit'][0],
    isLive: () => boolean,
  ): Promise<AssistantAttemptStatus> {
    const attempt = session.attempts.get(command.attemptId);
    if (!attempt) return this._commit.status(command.attemptId, session.line);
    session.attempts.delete(command.attemptId);
    const fact = localOperation(command.pair.fact);
    const outcome = localOperation(command.pair.outcome);
    if (!fact || !outcome || !(await attempt.admission.evidence.refreshHead()))
      return this._refuse(attempt);
    return this._commit.commit(attempt.owner, {
      pair: { fact, outcome },
      prepareEvidence: attempt.admission.evidence.prepareLocalCheck,
      recheck: () =>
        this._admissible(attempt.admission, isLive) &&
        ![fact, outcome].some(({ entityId }) => this._ordinary.hasPendingWrite(entityId))
          ? 'admitted'
          : 'refused',
    });
  }

  private async _appendLegacy(
    session: DesktopSession,
    append: KrAppend,
    isLive: () => boolean,
  ): Promise<boolean> {
    const canWrite = (): boolean =>
      isLive() && session.write.permits(append.target?.krRef, append.scope);
    return (
      isLegacyKrAppend(append) &&
      (await this._journal.append(session.line, session.authority, append, canWrite)) &&
      isLive()
    );
  }

  private _refuse({
    plan,
  }: ActiveAttempt): ReturnType<AssistantCommitHostService['recordRefusal']> {
    return this._commit.recordRefusal(
      plan.attemptId,
      (stored) =>
        stored.executorId === plan.executorId && stored.clientId === plan.clientId,
    );
  }

  private async _links(
    session: DesktopSession,
    deadline: number,
    offered: KrRecord,
    decision: KrRecord,
    target: KrTarget,
    isLive: () => boolean,
    permitsWrite: () => boolean,
  ): Promise<KrLinks | undefined> {
    if (!permitsWrite()) return undefined;
    const exact = await this._journal.exact(target, [offered, decision]);
    const offeredWrapper = exact?.get(offered.key);
    const decisionWrapper = exact?.get(decision.key);
    if (
      !exact ||
      offeredWrapper === undefined ||
      decisionWrapper === undefined ||
      !isLive()
    ) {
      return undefined;
    }
    const evidence = await this._proof.read(
      session.line,
      [
        { entityId: PREFIX + offered.key, wrapper: offeredWrapper },
        { entityId: PREFIX + decision.key, wrapper: decisionWrapper },
      ],
      isLive,
      session.authority,
    );
    const offeredProof = evidence?.links.at(0);
    const decisionProof = evidence?.links.at(1);
    if (
      !permitsWrite() ||
      !evidence?.isCurrent() ||
      !offeredProof ||
      !decisionProof ||
      !this._journal.matches(exact)
    )
      return undefined;
    for (const [id, proof] of session.proofs) {
      if (Date.now() >= proof.deadline) session.proofs.delete(id);
    }
    const proofId = crypto.randomUUID();
    session.proofs.set(proofId, { deadline, exact, evidence, permitsWrite });
    return {
      proofId,
      clientId: evidence.clientId,
      offered: offeredProof,
      decision: decisionProof,
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
  }

  private async _begin(
    session: DesktopSession,
    proofId: string,
    plan: AssistantAttemptPlan,
    isLive: () => boolean,
  ): Promise<KrHostBegin | undefined> {
    const admission = session.proofs.get(proofId);
    session.proofs.delete(proofId);
    const { lineId, profileId, generation } = session.line;
    if (
      !admission?.permitsWrite() ||
      plan.lineId !== lineId ||
      plan.profileId !== profileId ||
      plan.generation !== generation ||
      session.claimed.has(plan.attemptId)
    ) {
      return undefined;
    }
    const { clientId, links } = admission.evidence;
    const offered = links.at(0);
    const decision = links.at(1);
    if (
      !offered ||
      !decision ||
      plan.clientId !== clientId ||
      ![offered, decision].every((link, index) => {
        const ref = index === 0 ? plan.offered : plan.decision;
        return link.entityId === ref.entityId && link.opId === ref.opId;
      })
    ) {
      return undefined;
    }
    session.claimed.add(plan.attemptId);
    if (!(await admission.evidence.refreshHead())) return undefined;
    const result = await this._commit.begin({
      plan: {
        ...plan,
        accountId: session.line.accountId,
        httpsOrigin: session.line.httpsOrigin,
      },
      values: { offered: offered.wrapper, decision: decision.wrapper },
      prepareEvidence: admission.evidence.prepareLocalCheck,
      confirmFirst: () => this._admissible(admission, isLive),
    });
    if (result.state !== 'begin') return result;
    const attempt = { admission, plan, owner: result.owner };
    if (!isLive() || !admission.permitsWrite()) return this._refuse(attempt);
    session.attempts.set(result.attemptId, attempt);
    return { state: 'begin', attemptId: result.attemptId };
  }

  private _admissible(
    { deadline, exact, evidence, permitsWrite }: Admission,
    isLive: () => boolean,
  ): boolean {
    return (
      Date.now() < deadline &&
      isLive() &&
      permitsWrite() &&
      evidence.isCurrent() &&
      this._journal.matches(exact)
    );
  }
}
