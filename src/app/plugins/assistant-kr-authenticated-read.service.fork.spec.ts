import { fakeAsync, flushMicrotasks, TestBed, tick } from '@angular/core/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { CURRENT_SCHEMA_VERSION } from '@sp/shared-schema';
import { firstValueFrom, Subject } from 'rxjs';
import { DataInitStateService } from '../core/data-init/data-init-state.service';
import { HydrationStateService } from '../op-log/apply/hydration-state.service';
import { OperationCaptureService } from '../op-log/capture/operation-capture.service';
import { ActionType } from '../op-log/core/operation.types';
import { SyncProviderId } from '../op-log/sync-providers/provider.const';
import { SyncProviderManager } from '../op-log/sync-providers/provider-manager.service';
import type {
  OperationSyncCapable,
  SyncOperation,
} from '../op-log/sync-providers/provider.interface';
import { WrappedProviderService } from '../op-log/sync-providers/wrapped-provider.service';
import { OperationEncryptionService } from '../op-log/sync/operation-encryption.service';
import { AssistantKrAuthenticatedReadService } from './assistant-kr-authenticated-read.service';
import { checkKrPairing } from './assistant-kr-evidence-host';
import { digestKrText, krWirePosition } from './assistant-kr-readback-format';
import type {
  KrReadAuthorityCapture,
  KrReadAuthorityPort,
} from './assistant-kr-readback-ports';
import { bindKrSessionAuthority } from './assistant-kr-session-authority';

describe('AssistantKrAuthenticatedReadService first stock read', () => {
  const scope = {
    accountId: '42',
    httpsOrigin: 'https://stock.invalid',
    lineId: 'synthetic-line',
    profileId: 'desktop-a',
    generation: 1,
  };
  const encryptKey = 'synthetic-key';
  const config = {
    accessToken: 'test.' + btoa(JSON.stringify({ userId: 42 })) + '.test',
    baseUrl: scope.httpsOrigin,
    isEncryptionEnabled: true,
    encryptKey,
  };
  const wire: SyncOperation = {
    id: '01900000-0000-7000-8000-000000000001',
    actionType: ActionType.LOAD_ALL_DATA,
    opType: 'SYNC_IMPORT',
    entityType: 'ALL',
    clientId: 'syntheticClient',
    timestamp: 1000,
    vectorClock: { syntheticClient: 1 },
    schemaVersion: CURRENT_SCHEMA_VERSION,
    isPayloadEncrypted: true,
    payload: 'synthetic ciphertext',
  };
  const row = { op: wire, serverSeq: 1, receivedAt: 2000 };
  const deadlineMs = 1_000;

  let reader: AssistantKrAuthenticatedReadService;
  let hydration: HydrationStateService;
  let init: DataInitStateService;
  let capture: KrReadAuthorityCapture;
  let downloadOps: jasmine.Spy<OperationSyncCapable<'superSyncOps'>['downloadOps']>;
  let providers: { configEpoch: number };

  beforeEach(async () => {
    const { accountId, httpsOrigin, lineId } = scope;
    const line = { accountId, httpsOrigin, lineId };
    const source = await krWirePosition(row);
    const { opId, serverSeq, wireDigest } = source;
    const stockDigest = await digestKrText(
      JSON.stringify([
        'planner.assistant-kr.stock.v1',
        line,
        { opId, serverSeq, wireDigest },
        [],
      ]),
    );
    capture = {
      scope,
      registryRevision: 'initial',
      until: Date.now() + 60_000,
      initial: {
        kind: 'clean-pairing',
        anchor: { format: 1, line, source, stockDigest },
      },
    };

    downloadOps = jasmine.createSpy('downloadOps').and.resolveTo({
      ops: [row],
      latestSeq: 1,
      hasMore: false,
    });
    const active = { id: SyncProviderId.SuperSync };
    const provider = {
      providerMode: 'superSyncOps',
      getEncryptKey: () => Promise.resolve(encryptKey),
      downloadOps,
    };
    const providerManager = {
      configEpoch: 0,
      syncEpoch: 0,
      getActiveProvider: () => active,
      getProviderConfig: () => Promise.resolve(config),
    };
    providers = providerManager;
    const decryptOperations = (
      ops: SyncOperation[],
      key: string,
    ): Promise<SyncOperation[]> => {
      return new Promise((resolve) => {
        expect(ops).toEqual([wire]);
        expect(key).toBe(encryptKey);
        resolve([
          {
            ...wire,
            isPayloadEncrypted: false,
            payload: { pluginUserData: [{ id: 'ordinary', data: 'manual value' }] },
          },
        ]);
      });
    };
    TestBed.configureTestingModule({
      providers: [
        provideMockStore({ initialState: { pluginUserData: [] } }),
        { provide: SyncProviderManager, useValue: providerManager },
        {
          provide: WrappedProviderService,
          useValue: { getOperationSyncCapable: () => Promise.resolve(provider) },
        },
        { provide: OperationEncryptionService, useValue: { decryptOperations } },
        {
          provide: OperationCaptureService,
          useValue: { hasUnrecoveredPersistFailure: () => false },
        },
      ],
    });
    init = TestBed.inject(DataInitStateService);
    hydration = TestBed.inject(HydrationStateService);
    reader = TestBed.inject(AssistantKrAuthenticatedReadService);
  });

  afterEach(() => {
    hydration.endApplyingRemoteOps();
    hydration.closeSyncWindow();
  });

  const initialize = (): void => {
    init._neverUpdateOutsideDataInitService$.next(true);
    TestBed.tick();
  };

  const authorityPort = (isLive = (): boolean => true): KrReadAuthorityPort =>
    bindKrSessionAuthority(scope, capture, isLive).authority;

  it('waits for initial data and the end of hydration, then revokes the first read in a later window', async () => {
    const opened = new Subject<void>();
    const authorityOpened = firstValueFrom(opened);
    const deadline = Date.now() + 10_000;
    const isLive = (): boolean => Date.now() < deadline;
    const port = authorityPort(isLive);
    const pending = reader.admit(
      scope,
      isLive,
      {
        open: (requestedScope) => {
          opened.next();
          return port.open(requestedScope);
        },
      },
      deadline,
    );
    await authorityOpened;
    await Promise.resolve();
    expect(downloadOps).not.toHaveBeenCalled();

    hydration.startApplyingRemoteOps();
    initialize();
    await Promise.resolve();
    expect(downloadOps).not.toHaveBeenCalled();
    hydration.endApplyingRemoteOps();
    TestBed.tick();

    const isCurrent = await pending;
    expect(isCurrent?.()).toBeTrue();
    expect(downloadOps).toHaveBeenCalledOnceWith(0, undefined, 1);
    hydration.openSyncWindow(0);
    expect(isCurrent?.()).toBeFalse();
    hydration.closeSyncWindow();
    expect(isCurrent?.()).toBeFalse();
  });

  it('reads immediately when ready and invalidates the result after a configuration change', async () => {
    initialize();
    const isCurrent = await reader.admit(scope, () => true, authorityPort());

    expect(isCurrent?.()).toBeTrue();
    expect(downloadOps).toHaveBeenCalledOnceWith(0, undefined, 1);
    providers.configEpoch++;
    expect(isCurrent?.()).toBeFalse();
  });

  it('expires a waiting pairing at its deadline without leaving a queued stock read', fakeAsync(() => {
    initialize();
    hydration.openSyncWindow(0);
    TestBed.tick();
    const settled = jasmine.createSpy('settled');
    void checkKrPairing(reader, capture, Date.now() + deadlineMs).then(settled);

    tick(deadlineMs - 1);
    expect(settled).not.toHaveBeenCalled();
    expect(downloadOps).not.toHaveBeenCalled();
    tick(1);
    expect(settled).toHaveBeenCalledOnceWith(false);

    hydration.closeSyncWindow();
    TestBed.tick();
    flushMicrotasks();
    expect(downloadOps).not.toHaveBeenCalled();
  }));

  it('rejects a configuration change while waiting for the first stock read', fakeAsync(() => {
    hydration.openSyncWindow(0);
    initialize();
    const settled = jasmine.createSpy('settled');
    void checkKrPairing(reader, capture, Date.now() + deadlineMs).then(settled);
    flushMicrotasks();
    expect(settled).not.toHaveBeenCalled();

    providers.configEpoch++;
    hydration.closeSyncWindow();
    TestBed.tick();
    flushMicrotasks();
    expect(settled).toHaveBeenCalledOnceWith(false);
    expect(downloadOps).not.toHaveBeenCalled();
  }));

  it('rejects protected admission during hydration without waiting for readiness', async () => {
    hydration.openSyncWindow(0);
    initialize();

    expect(await reader.admit(scope, () => true, authorityPort())).toBeUndefined();
    hydration.closeSyncWindow();
    TestBed.tick();
    expect(downloadOps).not.toHaveBeenCalled();
  });
});
