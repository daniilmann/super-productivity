import { inject, Injectable } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import type { KrRecord } from '../../../electron/assistant-exchange/kr-document';
import type {
  KrAppend,
  KrHostEnvelope,
  KrHostBegin,
  KrLinks,
  KrHostPreload,
  KrLine,
  KrTarget,
} from '../../../electron/assistant-exchange/kr-host-protocol';
import type { AssistantMeasurementSnapshot } from '../../../electron/assistant-exchange/measurement-package';
import { DataInitStateService } from '../core/data-init/data-init-state.service';
import { OperationCaptureService } from '../op-log/capture/operation-capture.service';
import { HydrationStateService } from '../op-log/apply/hydration-state.service';
import type {
  AssistantAttemptPlan,
  AssistantAttemptStatus,
} from '../op-log/persistence/assistant-journal.types';
import { CURRENT_SCHEMA_VERSION } from '../op-log/persistence/schema-migration.service';
import { ImmediateUploadService } from '../op-log/sync/immediate-upload.service';
import { OperationWriteFlushService } from '../op-log/sync/operation-write-flush.service';
import {
  AssistantCommitHostService,
  AssistantCommitOwner,
} from './assistant-commit-host.service';
import {
  AssistantKrLinkProofService,
  KrLinkEvidence,
} from './assistant-kr-link-proof.service';
import { MAX_PLUGIN_DATA_SIZE } from './plugin-persistence.model';
import { PluginUserPersistenceService } from './plugin-user-persistence.service';
import { upsertPluginUserData } from './store/plugin.actions';
import { selectPluginUserDataFeatureState } from './store/plugin-user-data.reducer';
import { encodeForPersist } from './util/plugin-data-codec';

import {
  decodeExact,
  isJournalKey,
  localOperation,
  isKrKey,
  isUuid,
  readKrJournal,
  WIPE,
} from './assistant-kr-journal-projection';

const PREFIX = 'sp-telos:';

interface DesktopSession {
  readonly id: string;
  readonly line: KrLine;
  readonly proofs: Map<string, Admission>;
  readonly attempts: Map<string, ActiveAttempt>;
  readonly claimed: Set<string>;
  isCurrent(): boolean;
}

interface Admission {
  readonly deadline: number;
  readonly exact: ReadonlyMap<string, string | undefined>;
  readonly evidence: KrLinkEvidence;
}

interface ActiveAttempt {
  readonly admission: Admission;
  readonly plan: AssistantAttemptPlan;
  readonly owner: AssistantCommitOwner;
}

@Injectable({ providedIn: 'root' })
export class AssistantKrDesktopHostService {
  private readonly _store = inject(Store);
  private readonly _write = inject(OperationWriteFlushService);
  private readonly _ordinary = inject(PluginUserPersistenceService);
  private readonly _commit = inject(AssistantCommitHostService);
  private readonly _proof = inject(AssistantKrLinkProofService);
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
    const { plannerAssistantKrHost } = window as Window & {
      plannerAssistantKrHost?: KrHostPreload;
    };
    plannerAssistantKrHost?.connect((request) => this._receive(request));
  }

  private async _receive({
    documentId,
    deadline,
    command,
  }: KrHostEnvelope): Promise<unknown> {
    if (Date.now() >= deadline) return undefined;
    if (command.operation === 'open') {
      this._close();
      this._opening = documentId;
      const isCurrent = await this._proof.bind(command.line);
      if (!isCurrent || this._opening !== documentId || Date.now() >= deadline)
        return false;
      this._opening = undefined;
      this._session = {
        id: documentId,
        line: command.line,
        proofs: new Map(),
        attempts: new Map(),
        claimed: new Set(),
        isCurrent,
      };
      return true;
    }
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
      case 'snapshot':
        return this._snapshot(command.krRef, isLive);
      case 'journal':
        return this._journal(command.proposalId, isLive);
      case 'append':
        return this._append(command.append, isLive);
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
        if (!fact || !outcome) return this._refuse(attempt);
        return this._commit.commit(attempt.owner, {
          pair: { fact, outcome },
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
        return this._commit.status(command.attemptId, session.line);
    }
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

  private _refuse({ plan }: ActiveAttempt): Promise<AssistantAttemptStatus> {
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

  private async _snapshot(
    krRef: string,
    isLive: () => boolean,
  ): Promise<AssistantMeasurementSnapshot | undefined> {
    if (!this._canRead() || !isKrKey(krRef)) return undefined;
    const raw = this._raw(krRef);
    const wipe = this._raw(WIPE);
    if (raw === undefined) return undefined;
    const [bytes, wipeBytes] = await Promise.all([
      decodeExact(raw),
      wipe === undefined ? undefined : decodeExact(wipe),
    ]);
    if (
      !isLive() ||
      !this._matches(
        new Map([
          [krRef, raw],
          [WIPE, wipe],
        ]),
      )
    )
      return undefined;
    return { bytes, wipeBytes };
  }

  private async _journal(
    proposalId: string,
    isLive: () => boolean,
  ): Promise<KrRecord[] | undefined> {
    if (!this._canRead() || !isUuid(proposalId)) return undefined;
    const entities = this._entities();
    const inspected = new Map<string, string | undefined>();
    const records = await readKrJournal(
      proposalId,
      (key) => {
        const raw = entities.find(({ id }) => id === PREFIX + key)?.data;
        inspected.set(key, raw);
        return raw;
      },
      isLive,
    );
    return isLive() && this._matches(inspected) ? records : undefined;
  }

  private async _append(
    { insert, parents, target }: KrAppend,
    isLive: () => boolean,
  ): Promise<boolean> {
    if (
      !isJournalKey(insert.key) ||
      new Blob([insert.value]).size > MAX_PLUGIN_DATA_SIZE ||
      parents.length > 2 ||
      parents.some(({ key }) => !isJournalKey(key))
    ) {
      return false;
    }
    const exact = await this._exact(target, parents);
    if (!exact || !isLive()) return false;
    const before = this._raw(insert.key);
    if (before !== undefined && (await decodeExact(before)) !== insert.value)
      return false;
    const wrapper = await encodeForPersist(insert.value);
    const written = await this._write.flushThenRunExclusive(() => {
      const expected = new Map(exact).set(insert.key, before);
      if (!isLive() || !this._matches(expected)) return Promise.resolve(false);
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
    return isLive() && this._canRead() && this._raw(insert.key) === (before ?? wrapper);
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
      {
        offered: { entityId: PREFIX + offered.key, wrapper: offeredWrapper },
        decision: { entityId: PREFIX + decision.key, wrapper: decisionWrapper },
      },
      isLive,
    );
    if (!evidence || !isLive() || !this._matches(exact)) return undefined;
    for (const [id, proof] of session.proofs) {
      if (Date.now() >= proof.deadline) session.proofs.delete(id);
    }
    const proofId = crypto.randomUUID();
    session.proofs.set(proofId, { deadline, exact, evidence });
    return {
      proofId,
      clientId: evidence.clientId,
      offered: evidence.offered,
      decision: evidence.decision,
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
    const { clientId, offered, decision } = admission.evidence;
    if (
      plan.clientId !== clientId ||
      ![offered, decision].every((link, index) => {
        const ref = index === 0 ? plan.offered : plan.decision;
        return link.entityId === ref.entityId && link.opId === ref.opId;
      })
    ) {
      return undefined;
    }
    session.claimed.add(plan.attemptId);
    const result = await this._commit.begin({
      plan,
      values: { offered: offered.wrapper, decision: decision.wrapper },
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
    const exact = new Map<string, string | undefined>();
    const current = async (key: string, expected?: string): Promise<boolean> => {
      const raw = this._raw(key);
      exact.set(key, raw);
      return (raw === undefined ? undefined : await decodeExact(raw)) === expected;
    };
    if (
      target &&
      (!isKrKey(target.krRef) ||
        !(await current(target.krRef, target.snapshot.bytes)) ||
        !(await current(WIPE, target.snapshot.wipeBytes)))
    )
      return undefined;
    for (const { key, value } of records) {
      if (!isJournalKey(key) || !(await current(key, value))) return undefined;
    }
    return this._matches(exact) ? exact : undefined;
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
