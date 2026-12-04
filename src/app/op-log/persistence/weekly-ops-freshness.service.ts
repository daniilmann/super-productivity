import { inject, Injectable, Injector } from '@angular/core';
import { Action, ScannedActionsSubject, Store } from '@ngrx/store';
import { ImexViewService } from '../../imex/imex-meta/imex-view.service';
import { loadAllData } from '../../root-store/meta/load-all-data.action';
import { HydrationStateService } from '../apply/hydration-state.service';
import type { BulkReplayReducerFailure } from '../apply/bulk-replay-failure-collector';
import { replayStoredRestoreApplications } from '../apply/bulk-weekly-restore';
import { runWithLoadAllDataFailureCollector } from '../apply/load-all-data-failure-guard.meta-reducer';
import type { Operation, OperationLogEntry } from '../core/operation.types';
import { OpLog } from '../../core/log';
import type { AppDataComplete } from '../model/model-config';
import type { OperationLogStoreService } from './operation-log-store.service';
import {
  completeHydratedArchiveRestores,
  readHydrationRestoreApplications,
} from './local-weekly-restore';
import { TabSeqFrontierService } from './tab-seq-frontier.service';
import {
  dispatchAndCheckReduction,
  matchesInstalledTaskProjection,
} from './weekly-live-projection';

interface ImportStamp {
  readonly opId: string;
  readonly clientId: string;
  readonly baselineSeq: number;
  readonly baselineRevision: number;
}

interface InstalledWeeklyBasis {
  readonly anchorSeq: number;
  readonly baselineRevision: number;
  readonly importStamp?: ImportStamp;
}

interface HydrationRun {
  basis: InstalledWeeklyBasis | null;
  coveredSeq?: number;
  eligible: boolean;
}

interface ReplayFrontier {
  establish(seq: number): void;
  establishEmptyTail(coveredSeq: number, entryCount: number): Promise<void>;
}

interface ImportRun {
  stamp: ImportStamp | null;
  eligible: boolean;
}

export interface WeeklyImportRun {
  beforeCommit(): number;
  recordCommitted(op: Pick<Operation, 'id' | 'clientId'>, revisionBefore: number): void;
  install(store: Store, data: AppDataComplete): void;
  finish(): void;
}

/** Local evidence that the baseline stamped by the op log has reached the live Store. */
@Injectable({ providedIn: 'root' })
export class WeeklyOpsFreshness {
  private readonly _frontier = inject(TabSeqFrontierService);
  private readonly _view = inject(ImexViewService);
  private readonly _hydrationState = inject(HydrationStateService);
  private readonly _injector = inject(Injector);
  private readonly _scanned = inject(ScannedActionsSubject, { optional: true });
  private readonly _imports = new Set<ImportRun>();
  private readonly _hydrations = new Set<HydrationRun>();
  private _installed: InstalledWeeklyBasis | null = null;
  private _installUncertain = false;

  /** Re-read synchronously after async work and compare by reference to the original basis. */
  get installedBasis(): InstalledWeeklyBasis | null {
    const basis = this._installed;
    return basis &&
      !this.isCacheSavePaused() &&
      this._hydrationAllowsInstall() &&
      this._isCurrentRevision(basis.baselineRevision)
      ? basis
      : null;
  }

  isCurrentAt(
    basis: InstalledWeeklyBasis | null,
    clientId: string,
    lastSeq: number,
    prunedThrough: number | null,
  ): boolean {
    const frontier = this._frontier.frontierSeq;
    return (
      basis !== null &&
      basis === this.installedBasis &&
      (!basis.importStamp || basis.importStamp.clientId === clientId) &&
      (frontier === lastSeq ||
        (frontier === null && lastSeq === 0 && basis.anchorSeq === 0)) &&
      this._frontier.isSaveSafeAt(lastSeq) &&
      prunedThrough !== null &&
      prunedThrough <= basis.anchorSeq &&
      basis.anchorSeq <= lastSeq
    );
  }

  isCacheSavePaused(): boolean {
    return (
      this._imports.size > 0 ||
      this._view.isDataImportInProgress ||
      this._installUncertain
    );
  }

  beginHydration(log: OperationLogStoreService): (completed: boolean) => Promise<void> {
    this._invalidateOverlappingRuns();
    const run: HydrationRun = { eligible: this._canStartInstallation(), basis: null };
    this._hydrations.add(run);
    const canPublish = (basis: InstalledWeeklyBasis): boolean =>
      run.eligible &&
      !this._view.isDataImportInProgress &&
      this._isCurrentRevision(basis.baselineRevision);
    return async (completed) => {
      if (!this._hydrations.has(run)) return;
      const { basis, coveredSeq } = run;
      if (completed && basis && coveredSeq !== undefined && canPublish(basis)) {
        try {
          await completeHydratedArchiveRestores(this._injector, log, coveredSeq, () =>
            canPublish(basis),
          );
        } catch {
          OpLog.warn(
            'Could not resume local restore archive checkpoints during hydration',
          );
        }
      }
      this._hydrations.delete(run);
      if (completed && basis && this._hydrations.size === 0 && canPublish(basis)) {
        this._publish(basis);
      }
    };
  }

  readonly confirmHydrationStep = (confirmed: boolean): boolean => {
    if (!confirmed) {
      for (const run of this._hydrations) run.eligible = false;
    }
    return confirmed;
  };

  async replayFrom(
    log: Pick<OperationLogStoreService, 'getLastSeq' | 'getPrunedThrough'>,
    anchorSeq: number,
    fallbackCause?: unknown,
  ): Promise<ReplayFrontier> {
    const prunedThrough = fallbackCause === undefined ? await log.getPrunedThrough() : 0;
    const prunedGap = prunedThrough === null || prunedThrough > anchorSeq;
    this.confirmHydrationStep(!prunedGap && fallbackCause === undefined);
    const establish = (seq: number): void => {
      this._frontier.establishFrontier(seq, prunedGap);
      for (const run of this._hydrations) {
        if (run.eligible) {
          run.basis = {
            anchorSeq,
            baselineRevision: this._frontier.baseline.baselineRevision,
          };
          run.coveredSeq = seq;
        }
      }
    };
    return {
      establish,
      establishEmptyTail: async (coveredSeq, entryCount) => {
        const isEmpty = entryCount === 0 && (await log.getLastSeq()) === 0;
        establish(isEmpty ? 0 : coveredSeq);
      },
    };
  }

  async prepareReplay(
    batch: {
      operations: readonly Operation[];
      sourceEntryByOpId: ReadonlyMap<string, OperationLogEntry>;
    },
    failures: readonly BulkReplayReducerFailure[],
  ): Promise<(action: Action) => void> {
    const applications = await readHydrationRestoreApplications(
      this._injector,
      batch.operations,
      batch.sourceEntryByOpId,
    );
    const store = this._injector.get(Store);
    return (action) => {
      const reduced = dispatchAndCheckReduction(this._scanned, action, () => {
        replayStoredRestoreApplications(action, applications, () => {
          store.dispatch(action);
        });
      });
      this.confirmHydrationStep(reduced && failures.length === 0);
    };
  }

  loadHydrationData(data: unknown, collectFailure = false): Error | undefined {
    const { confirmed, failure } = this._loadData(data, collectFailure);
    this.confirmHydrationStep(confirmed);
    return failure;
  }

  installRawRebuildDefaults(
    data: unknown,
    proveInstallation: boolean,
  ): number | undefined {
    if (!proveInstallation || !this._canStartInstallation()) {
      this._injector
        .get(Store)
        .dispatch(loadAllData({ appDataComplete: data as AppDataComplete }));
      return;
    }

    const revision = this._frontier.baseline.baselineRevision;
    return this._loadData(data, false).confirmed ? revision : undefined;
  }

  /** Capture the installed frontier before the durable completion can yield. */
  captureRawRebuildBasis(
    revisionBeforeEstablish: number | undefined,
  ): (() => void) | undefined {
    const { baselineSeq, baselineRevision } = this._frontier.baseline;
    if (
      revisionBeforeEstablish === undefined ||
      baselineRevision !== revisionBeforeEstablish + 1 ||
      baselineSeq === null
    ) {
      return;
    }
    return () => {
      if (
        this._canStartInstallation() &&
        this._hydrationAllowsInstall() &&
        this._isCurrentRevision(baselineRevision) &&
        this._frontier.frontierSeq === baselineSeq
      ) {
        this._publish({ anchorSeq: baselineSeq, baselineRevision });
      }
    };
  }

  private _loadData(
    data: unknown,
    collectFailure: boolean,
  ): { confirmed: boolean; failure: Error | undefined } {
    const store = this._injector.get(Store);
    const action = loadAllData({ appDataComplete: data as AppDataComplete });
    let failure: Error | undefined;
    const dispatch = (): void => {
      store.dispatch(action);
    };
    const reduced = dispatchAndCheckReduction(
      this._scanned,
      action,
      () => {
        if (collectFailure) {
          runWithLoadAllDataFailureCollector((error) => (failure = error), dispatch);
        } else {
          dispatch();
        }
      },
      () => matchesInstalledTaskProjection(store, action),
    );
    return { confirmed: !failure && reduced, failure };
  }

  async commitImport(
    run: WeeklyImportRun,
    log: OperationLogStoreService,
    replacement: Parameters<
      OperationLogStoreService['runDestructiveStateReplacement']
    >[0],
  ): Promise<void> {
    const revisionBefore = run.beforeCommit();
    await log.runDestructiveStateReplacement(replacement);
    run.recordCommitted(replacement.syncImportOp, revisionBefore);
  }

  beginImport(): WeeklyImportRun {
    this._invalidateOverlappingRuns();
    const run: ImportRun = { eligible: this._canStartInstallation(), stamp: null };
    this._imports.add(run);
    if (this._imports.size === 1) this._view.setDataImportInProgress(true);
    const finish = (): void => {
      if (this._imports.delete(run) && this._imports.size === 0) {
        this._view.setDataImportInProgress(false);
      }
    };
    return {
      beforeCommit: () => {
        this._installUncertain = true;
        return this._frontier.baseline.baselineRevision;
      },
      recordCommitted: (op, revisionBefore) => {
        const { baselineSeq, baselineRevision } = this._frontier.baseline;
        if (baselineSeq !== null && baselineRevision === revisionBefore + 1) {
          run.stamp = {
            opId: op.id,
            clientId: op.clientId,
            baselineSeq,
            baselineRevision,
          };
        }
      },
      install: (store, data) => {
        this._installImport(run, store, data);
        finish();
      },
      finish,
    };
  }

  private _installImport(run: ImportRun, store: Store, data: AppDataComplete): void {
    const stamp = this._validImportStamp(run);
    let installed = false;
    try {
      const action = loadAllData({ appDataComplete: data });
      const install = { failed: false };
      const reduced = runWithLoadAllDataFailureCollector(
        {
          onFailure: () => {
            install.failed = true;
          },
        },
        () =>
          dispatchAndCheckReduction(
            this._scanned,
            action,
            () => {
              store.dispatch(action);
            },
            () => matchesInstalledTaskProjection(store, action),
          ),
      );
      installed = !install.failed && reduced;
    } catch {
      // The import boundary reports the fixed installation category below.
    }
    if (!installed) {
      const error = new Error('loadAllDataInstallFailed');
      delete error.stack;
      throw error;
    }
    if (stamp && stamp === this._validImportStamp(run)) {
      this._publish({
        anchorSeq: stamp.baselineSeq,
        baselineRevision: stamp.baselineRevision,
        importStamp: stamp,
      });
    }
  }

  private _validImportStamp(run: ImportRun): ImportStamp | null {
    const stamp = run.stamp;
    return stamp &&
      run.eligible &&
      this._imports.has(run) &&
      this._imports.size === 1 &&
      this._hydrationAllowsInstall() &&
      this._isCurrentRevision(stamp.baselineRevision) &&
      this._frontier.frontierSeq === stamp.baselineSeq
      ? stamp
      : null;
  }

  private _canStartInstallation(): boolean {
    return (
      this._imports.size === 0 &&
      this._hydrations.size === 0 &&
      !this._view.isDataImportInProgress
    );
  }

  private _hydrationAllowsInstall(): boolean {
    return (
      this._hydrations.size === 0 &&
      !this._hydrationState.isHydrationInProgress() &&
      !this._hydrationState.isHydrationFallbackActive()
    );
  }

  private _isCurrentRevision(revision: number): boolean {
    return (
      this._frontier.baseline.baselineRevision === revision &&
      !this._frontier.hasKnownForeignWrites()
    );
  }

  private _invalidateOverlappingRuns(): void {
    this._installed = null;
    this.confirmHydrationStep(false);
    for (const run of this._imports) run.eligible = false;
  }

  private _publish(basis: InstalledWeeklyBasis): void {
    this._installed = basis;
    this._installUncertain = false;
  }
}
