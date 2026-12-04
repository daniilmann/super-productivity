import { TestBed, fakeAsync, flushMicrotasks } from '@angular/core/testing';
import { provideEffects } from '@ngrx/effects';
import { Store, provideStore } from '@ngrx/store';
import { SnackService } from '../core/snack/snack.service';
import { ClientIdService } from '../core/util/client-id.service';
import { OperationCaptureService } from '../op-log/capture/operation-capture.service';
import { OperationLogEffects } from '../op-log/capture/operation-log.effects';
import { LOCK_NAMES } from '../op-log/core/operation-log.const';
import { OperationLogCompactionService } from '../op-log/persistence/operation-log-compaction.service';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { ImmediateUploadService } from '../op-log/sync/immediate-upload.service';
import { LockService } from '../op-log/sync/lock.service';
import { SuperSyncStatusService } from '../op-log/sync/super-sync-status.service';
import { VectorClockService } from '../op-log/sync/vector-clock.service';
import { JournalProfileStorage } from './journal-profile-storage';
import { PluginUserDataState } from './plugin-persistence.model';
import { upsertPluginUserData } from './store/plugin.actions';
import {
  PLUGIN_USER_DATA_FEATURE_NAME,
  pluginUserDataReducer,
  selectPluginUserDataFeatureState,
} from './store/plugin-user-data.reducer';

const CLIENT_ID = 'journal-test-client';
const ENTITY_ID = 'sp-telos:journal-entry:70ad7bc1-4044-4f8e-a5c6-ab2706a93084';
const ENTRY = {
  id: ENTITY_ID,
  data: JSON.stringify({
    at: 1796112000000,
    createdAt: 1796112000000,
    kind: 'journal-entry',
    text: 'Запись дня',
    v: 2,
    ver: 'b6db904f-8ca6-41f3-914a-ecf117ed5fdc',
  }),
};

type UpsertAction = ReturnType<typeof upsertPluginUserData>;
type State = { [PLUGIN_USER_DATA_FEATURE_NAME]: PluginUserDataState };

describe('journal profile storage through NgRx append', () => {
  let storage: JournalProfileStorage;
  let store: Store<State>;
  let append: jasmine.Spy<OperationLogStoreService['appendWithVectorClockOverwrite']>;
  let resolveAppend: (seq: number) => void;
  let rejectAppend: (error: Error) => void;
  let lockHeld: boolean;

  const dispatch = (action: UpsertAction): void => {
    // Account for capture as the root meta-reducer does, without its global setup.
    TestBed.inject(OperationCaptureService).incrementPending(action);
    store.dispatch(action);
  };

  const reserve = (action: UpsertAction): jasmine.Spy => {
    const settled = jasmine.createSpy('journal append outcome');
    void storage.reserve(action).then(settled);
    return settled;
  };

  beforeEach(() => {
    lockHeld = false;
    const lockRequest: LockService['request'] = async (name, callback) => {
      expect(name).toBe(LOCK_NAMES.OPERATION_LOG);
      expect(lockHeld).toBeFalse();
      lockHeld = true;
      try {
        return await callback();
      } finally {
        lockHeld = false;
      }
    };

    append = jasmine.createSpy('appendWithVectorClockOverwrite').and.callFake(() => {
      expect(lockHeld).toBeTrue();
      return new Promise<number>((resolve, reject) => {
        resolveAppend = resolve;
        rejectAppend = reject;
      });
    });

    TestBed.configureTestingModule({
      providers: [
        provideStore({ [PLUGIN_USER_DATA_FEATURE_NAME]: pluginUserDataReducer }),
        provideEffects(OperationLogEffects),
        { provide: LockService, useValue: { request: lockRequest } },
        {
          provide: OperationLogStoreService,
          useValue: {
            appendWithVectorClockOverwrite: append,
            clearVectorClockCache: jasmine.createSpy('clearVectorClockCache'),
            getCompactionCounter: jasmine
              .createSpy('getCompactionCounter')
              .and.resolveTo(0),
          },
        },
        {
          provide: VectorClockService,
          useValue: { getCurrentVectorClock: () => Promise.resolve({}) },
        },
        {
          provide: ClientIdService,
          useValue: { getOrGenerateClientId: () => Promise.resolve(CLIENT_ID) },
        },
        {
          provide: OperationLogCompactionService,
          useValue: jasmine.createSpyObj<OperationLogCompactionService>(
            'OperationLogCompactionService',
            ['compact'],
          ),
        },
        {
          provide: SnackService,
          useValue: jasmine.createSpyObj<SnackService>('SnackService', ['open']),
        },
        {
          provide: ImmediateUploadService,
          useValue: jasmine.createSpyObj<ImmediateUploadService>(
            'ImmediateUploadService',
            ['trigger'],
          ),
        },
        {
          provide: SuperSyncStatusService,
          useValue: jasmine.createSpyObj<SuperSyncStatusService>(
            'SuperSyncStatusService',
            ['updatePendingOpsStatus'],
          ),
        },
      ],
    });

    store = TestBed.inject<Store<State>>(Store);
    storage = TestBed.inject(JournalProfileStorage);
  });

  it('settles only from the append of the reserved action object', fakeAsync(() => {
    const action = upsertPluginUserData({ pluginUserData: ENTRY });
    const otherAction = upsertPluginUserData({ pluginUserData: ENTRY });
    expect(otherAction).toEqual(action);
    expect(otherAction).not.toBe(action);

    dispatch(otherAction);
    flushMicrotasks();
    expect(append).toHaveBeenCalledTimes(1);

    const settled = reserve(action);
    dispatch(action);
    expect(store.selectSignal(selectPluginUserDataFeatureState)()).toEqual([ENTRY]);
    flushMicrotasks();
    expect(settled).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledTimes(1);

    resolveAppend(16);
    flushMicrotasks();
    expect(settled).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledTimes(2);
    const [operation, source] = append.calls.mostRecent().args;
    expect(source).toBe('local');
    expect(operation).toEqual(
      jasmine.objectContaining({
        actionType: upsertPluginUserData.type,
        entityType: 'PLUGIN_USER_DATA',
        entityId: ENTITY_ID,
        clientId: CLIENT_ID,
      }),
    );

    resolveAppend(17);
    flushMicrotasks();
    expect(settled).toHaveBeenCalledOnceWith({
      state: 'committed',
      opId: operation.id,
      seq: 17,
      clientId: CLIENT_ID,
    });
  }));

  it('reports an append abort as a storage failure', fakeAsync(() => {
    const action = upsertPluginUserData({ pluginUserData: ENTRY });
    const settled = reserve(action);
    dispatch(action);
    flushMicrotasks();
    expect(append).toHaveBeenCalledTimes(1);

    rejectAppend(new DOMException('The write transaction was aborted', 'AbortError'));
    flushMicrotasks();
    expect(settled).toHaveBeenCalledOnceWith({ state: 'failed' });
  }));

  it('reports an undetermined outcome when storage loses the result of a started append', fakeAsync(() => {
    const action = upsertPluginUserData({ pluginUserData: ENTRY });
    const settled = reserve(action);
    dispatch(action);
    flushMicrotasks();
    expect(append).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();

    rejectAppend(new Error('Append result unavailable'));
    flushMicrotasks();
    expect(settled).toHaveBeenCalledOnceWith({ state: 'unknown' });
  }));

  it('reports an unread value when the reducer still exposes an aborted append', fakeAsync(() => {
    const action = upsertPluginUserData({ pluginUserData: ENTRY });
    const settled = reserve(action);
    dispatch(action);
    flushMicrotasks();
    expect(append).toHaveBeenCalledTimes(1);

    rejectAppend(new DOMException('The write transaction was aborted', 'AbortError'));
    flushMicrotasks();
    expect(settled).toHaveBeenCalledOnceWith({ state: 'failed' });
    expect(store.selectSignal(selectPluginUserDataFeatureState)()).toEqual([ENTRY]);

    const read = jasmine.createSpy('confirmed read');
    void storage.readCommitted(ENTITY_ID).then(read);
    flushMicrotasks();
    expect(read).toHaveBeenCalledOnceWith({ state: 'unread' });
  }));
});
