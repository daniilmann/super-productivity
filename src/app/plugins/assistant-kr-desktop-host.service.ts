import { inject, Injectable } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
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
import { DataInitStateService } from '../core/data-init/data-init-state.service';
import { OperationCaptureService } from '../op-log/capture/operation-capture.service';
import { HydrationStateService } from '../op-log/apply/hydration-state.service';
import type { AssistantAttemptPlan } from '../op-log/persistence/assistant-journal.types';
import { CURRENT_SCHEMA_VERSION } from '../op-log/persistence/schema-migration.service';
import { ImmediateUploadService } from '../op-log/sync/immediate-upload.service';
import { OperationWriteFlushService } from '../op-log/sync/operation-write-flush.service';
import { AssistantCommitHostService } from './assistant-commit-host.service';
import { AssistantKrDisplayHost } from './assistant-kr-display-host';
import { checkKrPairing, createKrEvidenceHost } from './assistant-kr-evidence-host';
import { AssistantKrAuthenticatedReadService } from './assistant-kr-authenticated-read.service';
import { AssistantKrLinkProofService } from './assistant-kr-link-proof.service';
import { AssistantKrReadbackService } from './assistant-kr-readback.service';
import type {
  ActiveAttempt,
  Admission,
  DesktopSession,
} from './assistant-kr-desktop-session';
import { bindKrSessionAuthority } from './assistant-kr-session-authority';
import { PluginUserPersistenceService } from './plugin-user-persistence.service';
import { upsertPluginUserData } from './store/plugin.actions';
import { selectPluginUserDataFeatureState } from './store/plugin-user-data.reducer';

import {
  localOperation,
  prepareKrJournalAppend,
  readExactKrProjection,
  readKrJournal,
  readKrSnapshot,
} from './assistant-kr-journal-projection';

import { createKrRecoveryReader } from './assistant-kr-recovery';

const PREFIX = 'sp-telos:';

@Injectable({ providedIn: 'root' })
export class AssistantKrDesktopHostService {
  private readonly _display = inject(AssistantKrDisplayHost);
  private readonly _store = inject(Store);
  private readonly _write = inject(OperationWriteFlushService);
  private readonly _ordinary = inject(PluginUserPersistenceService);
  private readonly _commit = inject(AssistantCommitHostService);
  private readonly _proof = inject(AssistantKrLinkProofService);
  private readonly _reader = inject(AssistantKrAuthenticatedReadService);
  private readonly _readback = inject(AssistantKrReadbackService);
  private readonly _capture = inject(OperationCaptureService);
  private readonly _hydration = inject(HydrationStateService);
  private readonly _upload = inject(ImmediateUploadService);
  private readonly _entities = this._store.selectSignal(selectPluginUserDataFeatureState);
  private readonly _ready = toSignal(
    inject(DataInitStateService).isAllDataLoadedInitially$,
    {
      initialValue: false,
    },
  );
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
        return this._canRead()
          ? readKrSnapshot(
              command.krRef,
              (key) => this._raw(key),
              (exact) => isLive() && this._matches(exact),
            )
          : undefined;
      case 'journal': {
        if (!this._canRead()) return undefined;
        const entities = this._entities();
        return readKrJournal(
          command.proposalId,
          (key) => entities.find(({ id }) => id === PREFIX + key)?.data,
          (exact) => isLive() && this._matches(exact),
        );
      }
      case 'recoveryCandidates':
        return session.recovery.candidates(
          command.krRef,
          () => isLive() && this._canRead(),
        );
      case 'recover':
        return session.recovery.recover(command, () => isLive() && this._canRead());
      case 'append':
        return this._append(session, command.append, isLive);
      case 'links':
        return this._links(
          session,
          deadline,
          command.offered,
          command.decision,
          command.target,
          isLive,
        );
      case 'begin':
        return this._begin(session, command.proofId, command.plan, isLive);
      case 'commit': {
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
            ![fact, outcome].some(({ entityId }) =>
              this._ordinary.hasPendingWrite(entityId),
            )
              ? 'admitted'
              : 'refused',
        });
      }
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
          (exact) => this._matches(exact),
          (key) => this._raw(key),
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

  private _refuse({
    plan,
  }: ActiveAttempt): ReturnType<AssistantCommitHostService['recordRefusal']> {
    return this._commit.recordRefusal(
      plan.attemptId,
      (stored) =>
        stored.executorId === plan.executorId && stored.clientId === plan.clientId,
    );
  }

  private _canRead(): boolean {
    return (
      this._ready() &&
      !this._hydration.isInSyncWindow() &&
      !this._capture.hasUnrecoveredPersistFailure()
    );
  }

  private _raw(key: string): string | undefined {
    return this._entities().find(({ id }) => id === PREFIX + key)?.data;
  }

  private async _append(
    session: DesktopSession,
    append: KrAppend,
    isLive: () => boolean,
  ): Promise<boolean> {
    const { insert, parents, target } = append;
    const before = this._raw(insert.key);
    const wrapper = await prepareKrJournalAppend(append, before);
    if (wrapper === undefined || !isLive()) return false;
    const exact = await this._exact(target, parents);
    if (!exact) return false;
    const admitted = await this._reader.admit(session.line, isLive, session.authority);
    if (!admitted) return false;
    const written = await this._write.flushThenRunExclusive(() => {
      const expected = new Map(exact).set(insert.key, before);
      if (!admitted() || !this._matches(expected)) return Promise.resolve(false);
      if (before === undefined) {
        this._store.dispatch(
          upsertPluginUserData({
            pluginUserData: { id: PREFIX + insert.key, data: wrapper },
          }),
        );
      }
      return Promise.resolve(true);
    });
    if (!written) return false;
    await this._write.flushPendingWrites();
    this._upload.trigger();
    return isLive() && this._canRead() && this._raw(insert.key) === wrapper;
  }

  private async _links(
    session: DesktopSession,
    deadline: number,
    offered: KrRecord,
    decision: KrRecord,
    target: KrTarget,
    isLive: () => boolean,
  ): Promise<KrLinks | undefined> {
    const exact = await this._exact(target, [offered, decision]);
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
      !evidence?.isCurrent() ||
      !offeredProof ||
      !decisionProof ||
      !this._matches(exact)
    )
      return undefined;
    for (const [id, proof] of session.proofs) {
      if (Date.now() >= proof.deadline) session.proofs.delete(id);
    }
    const proofId = crypto.randomUUID();
    session.proofs.set(proofId, { deadline, exact, evidence });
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
      !admission ||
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
    if (!isLive()) return this._refuse(attempt);
    session.attempts.set(result.attemptId, attempt);
    return { state: 'begin', attemptId: result.attemptId };
  }

  private async _exact(
    target: KrTarget | undefined,
    records: readonly KrRecord[],
  ): Promise<ReadonlyMap<string, string | undefined> | undefined> {
    const exact = await readExactKrProjection(target, records, (key) => this._raw(key));
    return exact && this._matches(exact) ? exact : undefined;
  }

  private _matches(exact: ReadonlyMap<string, string | undefined>): boolean {
    return (
      this._canRead() &&
      Array.from(exact).every(
        ([key, raw]) =>
          !this._ordinary.hasPendingWrite(PREFIX + key) && this._raw(key) === raw,
      )
    );
  }

  private _admissible(
    { deadline, exact, evidence }: Admission,
    isLive: () => boolean,
  ): boolean {
    return (
      Date.now() < deadline && isLive() && evidence.isCurrent() && this._matches(exact)
    );
  }
}
