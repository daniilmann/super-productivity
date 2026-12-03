import { TestBed } from '@angular/core/testing';
import { provideEffects } from '@ngrx/effects';
import { provideStore, Store } from '@ngrx/store';
import { of } from 'rxjs';
import type { JournalProfileBindingV1 } from '../../../packages/plugin-api/src/journal-profile';
import { SnackService } from '../core/snack/snack.service';
import { ClientIdService } from '../core/util/client-id.service';
import { SyncWrapperService } from '../imex/sync/sync-wrapper.service';
import { WEB_JOURNAL_PROFILE, WebJournalProfile } from '../imex/sync/web-journal-profile';
import { convertOpToAction } from '../op-log/apply/operation-converter.util';
import {
  operationCaptureMetaReducer,
  setOperationCaptureService,
} from '../op-log/capture/operation-capture.meta-reducer';
import { OperationCaptureService } from '../op-log/capture/operation-capture.service';
import { OperationLogEffects } from '../op-log/capture/operation-log.effects';
import { LOCK_NAMES } from '../op-log/core/operation-log.const';
import { Operation } from '../op-log/core/operation.types';
import { OperationLogCompactionService } from '../op-log/persistence/operation-log-compaction.service';
import { OperationLogStoreService } from '../op-log/persistence/operation-log-store.service';
import { ImmediateUploadService } from '../op-log/sync/immediate-upload.service';
import { LockService } from '../op-log/sync/lock.service';
import { SuperSyncStatusService } from '../op-log/sync/super-sync-status.service';
import { VectorClockService } from '../op-log/sync/vector-clock.service';
import { IS_ONLINE$ } from '../util/is-online.token';
import { uuidv7 } from '../util/uuid-v7';
import { JournalProfileAdapter } from './journal-profile-adapter';
import type { JournalCaptureV1 } from './journal-profile-capture';
import { JOURNAL_WIPE_ID } from './journal-profile-storage';
import { JOURNAL_PLUGIN_ID } from './journal-profile-value';
import { PluginUserPersistenceService } from './plugin-user-persistence.service';
import { SaveStateService } from './save-confirmation/save-state.service';
import {
  PLUGIN_USER_DATA_FEATURE_NAME,
  pluginUserDataReducer,
  selectPluginUserDataFeatureState,
} from './store/plugin-user-data.reducer';
import {
  abortNextAppend,
  gate,
  journalRequest,
  pluginUpsert,
  savedReceipt,
  testQuotaRollback,
} from './testing/journal-profile-adapter.fixtures.fork.spec';
import { encodeForPersist } from './util/plugin-data-codec';
import { composeId } from './util/plugin-persistence-key.util';

const CLIENT = 'B_journalLocal';
const GENERATION = 'journal-test-generation';
const BINDING = 'journal-test-document' as JournalProfileBindingV1;
const UNREAD = { state: 'unread' } as const;
const UNKNOWN = { state: 'unknown' } as const;
const REJECTED = { state: 'rejected', code: 'capture-rejected' } as const;

describe('journal profile adapter', () => {
  let host: JournalCaptureV1;
  let log: OperationLogStoreService;
  let store: Store;
  let lock: LockService;
  let append: jasmine.Spy<OperationLogStoreService['appendWithVectorClockOverwrite']>;
  let realAppend: OperationLogStoreService['appendWithVectorClockOverwrite'];
  let triggerSync: jasmine.Spy;
  let reserveLocalAppend: jasmine.Spy<WebJournalProfile['reserveLocalAppend']>;
  let lockHeld: boolean;
  let activeDocument: boolean;

  beforeEach(async () => {
    lockHeld = false;
    activeDocument = true;
    reserveLocalAppend = jasmine
      .createSpy<WebJournalProfile['reserveLocalAppend']>('reserve local append')
      .and.returnValue(true);
    TestBed.configureTestingModule({
      providers: [
        provideStore(
          { [PLUGIN_USER_DATA_FEATURE_NAME]: pluginUserDataReducer },
          { metaReducers: [operationCaptureMetaReducer] },
        ),
        provideEffects(OperationLogEffects),
        {
          provide: WEB_JOURNAL_PROFILE,
          useValue: { captureGeneration: GENERATION, reserveLocalAppend },
        },
        { provide: SyncWrapperService, useValue: { syncState$: of('IN_SYNC') } },
        { provide: IS_ONLINE$, useValue: of(true) },
        {
          provide: VectorClockService,
          useValue: { getCurrentVectorClock: () => Promise.resolve({}) },
        },
        {
          provide: OperationLogCompactionService,
          useValue: jasmine.createSpyObj<OperationLogCompactionService>('compaction', [
            'compact',
          ]),
        },
        {
          provide: SnackService,
          useValue: jasmine.createSpyObj<SnackService>('snack', ['open']),
        },
        {
          provide: ImmediateUploadService,
          useValue: jasmine.createSpyObj<ImmediateUploadService>('immediate upload', [
            'trigger',
          ]),
        },
        {
          provide: SuperSyncStatusService,
          useValue: jasmine.createSpyObj<SuperSyncStatusService>('sync status', [
            'updatePendingOpsStatus',
          ]),
        },
      ],
    });
    setOperationCaptureService(TestBed.inject(OperationCaptureService));
    log = TestBed.inject(OperationLogStoreService);
    store = TestBed.inject<Store>(Store);
    await TestBed.inject(ClientIdService).persistClientId(CLIENT);
    lock = TestBed.inject(LockService);
    const request = lock.request.bind(lock);
    const observeLock: LockService['request'] = (name, callback, timeout) =>
      request(
        name,
        async () => {
          expect(name).toBe(LOCK_NAMES.OPERATION_LOG);
          expect(lockHeld).toBeFalse();
          lockHeld = true;
          try {
            return await callback();
          } finally {
            lockHeld = false;
          }
        },
        timeout,
      );
    spyOn(lock, 'request').and.callFake(observeLock);
    realAppend = log.appendWithVectorClockOverwrite.bind(log);
    append = spyOn(log, 'appendWithVectorClockOverwrite').and.callThrough();
    triggerSync = jasmine.createSpy('explicit sync').and.callFake(() => {
      expect(lockHeld).toBeFalse();
    });
    host = TestBed.inject(JournalProfileAdapter).createCapture({
      binding: BINDING,
      generation: GENERATION,
      isCurrent: () => activeDocument,
      triggerSync,
    });
  });

  const applyRemote = (op: Operation): Promise<void> =>
    lock.request(LOCK_NAMES.OPERATION_LOG, async () => {
      const seq = await log.appendWithVectorClockOverwrite(op, 'remote', {
        pendingApply: true,
      });
      const action = convertOpToAction(op);
      store.dispatch(action);
      await log.markApplied([seq]);
    });

  it('proves its own append, then issues an exact receipt and keeps ordinary saves working', async () => {
    const request = journalRequest('Кириллица '.repeat(130));
    const id = composeId(JOURNAL_PLUGIN_ID, request.key);
    const started = gate();
    const release = gate();
    append.and.callFake(async (op, source) => {
      if (op.entityId === id) {
        expect(lockHeld).toBeTrue();
        started.release();
        await release.promise;
      }
      return realAppend(op, source);
    });

    const capture = host.captureJournalWrite(BINDING, request);
    await started.promise;
    expect(await host.captureJournalWrite(BINDING, request)).toEqual({
      state: 'pending',
    });
    expect(triggerSync).not.toHaveBeenCalled();
    release.release();
    expect(await capture).toEqual({ state: 'committed', transferred: 1 });
    expect(triggerSync).toHaveBeenCalledTimes(1);
    expect(reserveLocalAppend).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledTimes(1);
    expect((await host.getJournalCaptureState(BINDING, request)).current).toEqual({
      state: 'value',
      ver: request.ver,
      value: request.value,
    });

    const own = (await log.getUnsynced()).find(({ op }) => op.entityId === id);
    if (!own) throw new Error('Journal operation was not recorded');
    expect((await host.getJournalSaveReceipt(BINDING, request)).receipt).toEqual(UNKNOWN);
    await log.markSynced([own.seq]);
    const respond = jasmine.createSpy('receipt response').and.callFake(() => {
      expect(lockHeld).toBeTrue();
    });
    const { receipt } = await host.getJournalSaveReceipt(BINDING, request, respond);
    expect(receipt).toEqual(await savedReceipt(request.value));
    expect(respond).toHaveBeenCalledTimes(1);

    const persistence = TestBed.inject(PluginUserPersistenceService);
    const goalKey = 'annual-goal:' + uuidv7();
    const goalId = composeId(JOURNAL_PLUGIN_ID, goalKey);
    const goalAppended = gate();
    append.and.callFake(async (op, source) => {
      const seq = await realAppend(op, source);
      if (op.entityId === goalId) goalAppended.release();
      return seq;
    });
    await persistence.persistPluginUserData(goalId, '{"v":1,"kind":"annual-goal"}');
    await goalAppended.promise;
    const goal = (await log.getUnsynced()).find(({ op }) => op.entityId === goalId);
    if (!goal) throw new Error('Goal operation was not recorded');
    await log.markSynced([goal.seq]);
    expect(
      (
        await TestBed.inject(SaveStateService).getSyncedDataSaveState(JOURNAL_PLUGIN_ID, [
          request.key,
          goalKey,
        ])
      ).keys,
    ).toEqual({
      [request.key]: UNKNOWN,
      [goalKey]: jasmine.objectContaining({ state: 'saved' }),
    });

    await TestBed.inject(ClientIdService).persistClientId('B_journalNewClient');
    expect((await host.getJournalSaveReceipt(BINDING, request)).receipt).toEqual(UNKNOWN);
  });

  it('keeps an unread backend and an invalid wipe unknown with no local side effects', async () => {
    const readTail = spyOn(log, 'getLastSeq').and.rejectWith(
      new Error('Unavailable tail'),
    );
    expect(await host.captureJournalWrite(BINDING, journalRequest())).toEqual(UNKNOWN);
    expect(append).not.toHaveBeenCalled();
    readTail.and.callThrough();

    await applyRemote(pluginUpsert(JOURNAL_WIPE_ID, '{"v":99}'));
    append.calls.reset();
    expect(await host.captureJournalWrite(BINDING, journalRequest())).toEqual(UNKNOWN);
    expect(append).not.toHaveBeenCalled();
    expect(triggerSync).not.toHaveBeenCalled();
    expect(reserveLocalAppend).not.toHaveBeenCalled();
  });

  it('requires an applied operation from the independent client to reject equal bytes', async () => {
    const request = journalRequest();
    const id = composeId(JOURNAL_PLUGIN_ID, request.key);
    const op = pluginUpsert(id, request.value);
    store.dispatch(convertOpToAction(op));
    expect(await host.captureJournalWrite(BINDING, request)).toEqual(UNKNOWN);
    await applyRemote(op);
    append.calls.reset();

    const observed = await host.getJournalCaptureState(BINDING, request);
    expect(observed.capture).toEqual(REJECTED);
    expect(observed.current).toEqual({
      state: 'value',
      ver: request.ver,
      value: request.value,
    });
    expect(await host.captureJournalWrite(BINDING, request)).toEqual(REJECTED);
    expect((await host.getJournalSaveReceipt(BINDING, request)).receipt).toEqual(UNKNOWN);
    expect(append).not.toHaveBeenCalled();
    expect(triggerSync).not.toHaveBeenCalled();
  });

  it('checks the original document again after waiting for the final base read', async () => {
    const request = journalRequest();
    const finalReadStarted = gate();
    const releaseRead = gate();
    const getLastSeq = log.getLastSeq.bind(log);
    let reads = 0;
    spyOn(log, 'getLastSeq').and.callFake(async () => {
      if (++reads === 2) {
        finalReadStarted.release();
        await releaseRead.promise;
      }
      return getLastSeq();
    });
    const capturing = host.captureJournalWrite(BINDING, request);
    await finalReadStarted.promise;
    activeDocument = false;
    releaseRead.release();
    expect(await capturing).toEqual(REJECTED);
    expect(store.selectSignal(selectPluginUserDataFeatureState)()).toEqual([]);
    expect(append).not.toHaveBeenCalled();
    expect(triggerSync).not.toHaveBeenCalled();
    expect(reserveLocalAppend).not.toHaveBeenCalled();
  });

  it('rejects an aborted append only after the previous applied snapshot is restored', async () => {
    const previous = journalRequest('Кириллица '.repeat(130));
    const previousBytes = await encodeForPersist(previous.value);
    const request = { ...journalRequest(), key: previous.key, base: previous.ver };
    const id = composeId(JOURNAL_PLUGIN_ID, request.key);
    const other = journalRequest();
    const otherId = composeId(JOURNAL_PLUGIN_ID, other.key);
    await applyRemote(pluginUpsert(id, previousBytes));
    await applyRemote(pluginUpsert(otherId, other.value));
    const getState = store.selectSignal(selectPluginUserDataFeatureState);
    const otherEntry = getState().find((entry) => entry.id === otherId);
    expect(otherEntry).toEqual({ id: otherId, data: other.value });
    append.calls.reset();
    const abort = abortNextAppend();
    expect(await host.captureJournalWrite(BINDING, request)).toEqual(UNKNOWN);
    expect(abort).toHaveBeenCalledTimes(1);
    const [op] = append.calls.mostRecent().args;
    expect(await log.getOpById(op.id)).toBeUndefined();
    const observation = spyOn(log, 'getOpById').and.rejectWith(new Error('Read failed'));
    expect(await host.getJournalCaptureState(BINDING, request)).toEqual(
      jasmine.objectContaining({ capture: UNKNOWN, current: UNREAD }),
    );
    expect(getState().find((entry) => entry.id === id)?.data).toEqual(request.value);
    observation.and.callThrough();
    expect(await host.getJournalCaptureState(BINDING, request)).toEqual(
      jasmine.objectContaining({
        capture: REJECTED,
        current: { state: 'value', ver: previous.ver, value: previous.value },
      }),
    );
    expect(getState().find((entry) => entry.id === id)?.data).toEqual(previousBytes);
    expect(getState().find((entry) => entry.id === otherId)).toBe(otherEntry);
    expect(await host.captureJournalWrite(BINDING, request)).toEqual(REJECTED);
    expect(append).toHaveBeenCalledTimes(1);
    expect(triggerSync).not.toHaveBeenCalled();
    expect((await host.getJournalSaveReceipt(BINDING, request)).receipt).toEqual(UNKNOWN);
    expect(
      TestBed.inject(OperationCaptureService).hasUnrecoveredPersistFailure(),
    ).toBeTrue();

    const retry = { ...journalRequest(), key: request.key, base: previous.ver };
    expect(await host.captureJournalWrite(BINDING, retry)).toEqual({
      state: 'committed',
      transferred: 1,
    });
  });

  testQuotaRollback(
    () => ({ host, log, store, append, triggerSync, applyRemote }),
    BINDING,
  );

  it('restores an absent key when the old-area reservation reconciles an abort', async () => {
    const request = journalRequest();
    const abort = abortNextAppend();
    expect(await host.captureJournalWrite(BINDING, request)).toEqual(UNKNOWN);
    expect(abort).toHaveBeenCalledTimes(1);
    const [, settled, reconcile] = reserveLocalAppend.calls.mostRecent().args;
    expect(await settled).toBeFalse();

    activeDocument = false;
    expect(await reconcile(() => lockHeld)).toBeTrue();
    activeDocument = true;
    expect(await host.getJournalCaptureState(BINDING, request)).toEqual(
      jasmine.objectContaining({ capture: REJECTED, current: { state: 'absent' } }),
    );
    expect(store.selectSignal(selectPluginUserDataFeatureState)()).toEqual([]);
    expect(append).toHaveBeenCalledTimes(1);
    expect(triggerSync).not.toHaveBeenCalled();
  });

  it('leaves an aborted address unknown after a newer write replaces its optimistic entry', async () => {
    const request = journalRequest();
    const id = composeId(JOURNAL_PLUGIN_ID, request.key);
    const abort = abortNextAppend();
    expect(await host.captureJournalWrite(BINDING, request)).toEqual(UNKNOWN);
    expect(abort).toHaveBeenCalledTimes(1);
    // Equal bytes still belong to a different write.
    await applyRemote(pluginUpsert(id, request.value));
    const entries = store.selectSignal(selectPluginUserDataFeatureState);
    const newerState = entries();

    expect(await host.getJournalCaptureState(BINDING, request)).toEqual(
      jasmine.objectContaining({ capture: UNKNOWN, current: UNREAD }),
    );
    expect(entries()).toBe(newerState);
    expect(entries()).toEqual([{ id, data: request.value }]);
    expect(append).toHaveBeenCalledTimes(2);
    expect(triggerSync).not.toHaveBeenCalled();
  });

  it('recovers the exact local operation after an ambiguous append result', async () => {
    const request = journalRequest();
    append.and.callFake(async (op, source) => {
      await realAppend(op, source);
      throw new Error('Append result lost');
    });
    expect(await host.captureJournalWrite(BINDING, request)).toEqual(UNKNOWN);
    const [, settled, reconcile] = reserveLocalAppend.calls.mostRecent().args;
    expect(await settled).toBeFalse();
    activeDocument = false;
    expect((await host.getJournalCaptureState(BINDING, request)).current).toEqual(UNREAD);
    expect(await reconcile(() => lockHeld)).toBeTrue();
    activeDocument = true;
    expect(await host.getJournalCaptureState(BINDING, request)).toEqual(
      jasmine.objectContaining({
        capture: { state: 'committed', transferred: 0 },
        current: { state: 'value', ver: request.ver, value: request.value },
      }),
    );
    expect(await host.captureJournalWrite(BINDING, request)).toEqual({
      state: 'committed',
      transferred: 0,
    });
    expect(append).toHaveBeenCalledTimes(1);
    expect(triggerSync).not.toHaveBeenCalled();
    expect((await host.getJournalSaveReceipt(BINDING, request)).receipt).toEqual(UNKNOWN);
    const [op] = append.calls.mostRecent().args;
    const entry = await log.getOpById(op.id);
    if (!entry) throw new Error('Journal operation was not recorded');
    await log.markSynced([entry.seq]);
    expect((await host.getJournalSaveReceipt(BINDING, request)).receipt).toEqual(
      await savedReceipt(request.value),
    );
    expect(
      (await host.getJournalCaptureState(BINDING, journalRequest())).current,
    ).toEqual(UNREAD);
  });
});
