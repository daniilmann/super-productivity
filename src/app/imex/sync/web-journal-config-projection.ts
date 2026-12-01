import { inject, Injectable } from '@angular/core';
import { type Action, type ActionReducer, Store } from '@ngrx/store';
import type { SyncConfig } from '../../features/config/global-config.model';
import { updateGlobalConfigSection } from '../../features/config/store/global-config.actions';
import { StateSnapshotService } from '../../op-log/backup/state-snapshot.service';
import { SyncCycleGuardService } from '../../op-log/sync/sync-cycle-guard.service';
import { WEB_JOURNAL_PROFILE } from './web-journal-profile';

type SyncUpdate = ReturnType<typeof updateGlobalConfigSection>;
const stagedUpdates = new WeakSet<Action>();
const projections = new WeakMap<Action, SyncUpdate>();

// Capture the ordinary config op without delivering the candidate state to
// observers. Project that same patch after the host confirms the transition.
export const journalConfigProjection = <State>(
  reducer: ActionReducer<State>,
): ActionReducer<State> => {
  return (state, action) => {
    const projection = projections.get(action);
    if (projection) {
      const committed = { ...projection, meta: { ...projection.meta, isRemote: true } };
      return reducer(state, committed);
    }
    const reduced = reducer(state, action);
    return stagedUpdates.has(action) && state !== undefined ? state : reduced;
  };
};

@Injectable()
export class WebJournalConfigProjection {
  private readonly _store = inject(Store);

  stage(sectionCfg: Partial<SyncConfig>): () => void {
    const update = updateGlobalConfigSection({
      sectionKey: 'sync',
      sectionCfg,
      isSkipSnack: true,
    });
    stagedUpdates.add(update);
    this._store.dispatch(update);
    return () => {
      const action = { type: '[Web Journal] Publish committed sync settings' };
      projections.set(action, update);
      this._store.dispatch(action);
    };
  }
}

@Injectable()
export class WebJournalStateSnapshot extends StateSnapshotService {
  private readonly _profile = inject(WEB_JOURNAL_PROFILE);
  private readonly _cycle = inject(SyncCycleGuardService);

  override getStateSnapshotForOperationLog(): ReturnType<
    StateSnapshotService['getStateSnapshotForOperationLog']
  > {
    // A snapshot must not advance past a staged config op while NgRx still
    // exposes the previous config. The op log remains available for recovery.
    this._profile.assertConfigProjected(this._cycle.isActive);
    return super.getStateSnapshotForOperationLog();
  }
}
