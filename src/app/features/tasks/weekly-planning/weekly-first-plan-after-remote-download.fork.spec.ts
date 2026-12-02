import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Store } from '@ngrx/store';
import { EMPTY, of } from 'rxjs';
import { DateService } from '../../../core/date/date.service';
import { GlobalTrackingIntervalService } from '../../../core/global-tracking-interval/global-tracking-interval.service';
import { ActionType, extractActionPayload } from '../../../op-log/core/operation.types';
import { SINGLETON_KEY, STORE_NAMES } from '../../../op-log/persistence/db-keys.const';
import { OperationLogStoreService } from '../../../op-log/persistence/operation-log-store.service';
import { TabSeqFrontierService } from '../../../op-log/persistence/tab-seq-frontier.service';
import { WeeklyOpsFreshness } from '../../../op-log/persistence/weekly-ops-freshness.service';
import { OperationLogSyncService } from '../../../op-log/sync/operation-log-sync.service';
import { OperationWriteFlushService } from '../../../op-log/sync/operation-write-flush.service';
import { SyncFuzzHarness } from '../../../op-log/testing/integration/sync-fuzz/sync-fuzz-harness';
import { ServerClock } from '../../../plugins/save-confirmation/server-clock';
import { allDataWasLoaded } from '../../../root-store/meta/all-data-was-loaded.actions';
import { ArchiveService } from '../../archive/archive.service';
import { TimeBlockDeleteSidecarService } from '../../calendar-integration/time-block/time-block-delete-sidecar.service';
import { DeletedTagTitlesSidecarService } from '../../issue/two-way-sync/deleted-tag-titles-sidecar.service';
import { DeletedTaskIssueSidecarService } from '../../issue/two-way-sync/deleted-task-issue-sidecar.service';
import { MenuTreeService } from '../../menu-tree/menu-tree.service';
import { INBOX_PROJECT } from '../../project/project.const';
import { TagService } from '../../tag/tag.service';
import { TimeTrackingService } from '../../time-tracking/time-tracking.service';
import { setActiveWorkContext } from '../../work-context/store/work-context.actions';
import { WorkContextType } from '../../work-context/work-context.model';
import { WorkContextService } from '../../work-context/work-context.service';
import { TaskFocusService } from '../task-focus.service';
import { TaskService } from '../task.service';
import { WeeklyTaskService } from './weekly-task.service';
import { WEEKLY_TASK_WRITE_ENABLED } from './weekly-task-write-gate';

describe('first weekly plan after downloading SuperSync state', () => {
  for (const restart of [false, true]) {
    it(`plans the first local task ${restart ? 'after restart' : 'without restarting'}`, async () => {
      const harness = await SyncFuzzHarness.create();
      const source = await harness.addDevice('WeeklySource');
      const joining = await harness.addDevice('WeeklyJoining');
      const injector = createEnvironmentInjector(
        [
          // The fixture changes work context directly and runs no tracking timer.
          {
            provide: Router,
            useValue: { events: EMPTY } satisfies Pick<Router, 'events'>,
          },
          {
            provide: GlobalTrackingIntervalService,
            useValue: {
              tick$: EMPTY,
              todayDateStr$: of(TestBed.inject(DateService).todayStr()),
              minuteTick$: of(undefined),
            } satisfies Pick<
              GlobalTrackingIntervalService,
              'tick$' | 'todayDateStr$' | 'minuteTick$'
            >,
          },
          ArchiveService,
          TimeBlockDeleteSidecarService,
          DeletedTagTitlesSidecarService,
          DeletedTaskIssueSidecarService,
          MenuTreeService,
          TagService,
          TimeTrackingService,
          WorkContextService,
          TaskFocusService,
          TaskService,
          WeeklyTaskService,
          { provide: WEEKLY_TASK_WRITE_ENABLED, useValue: true },
        ],
        TestBed.inject(EnvironmentInjector),
      );

      const remoteTitle = 'Task from the SuperSync account';
      const localTitle = 'First task after initial server download';
      const store = TestBed.inject(Store);
      const log = TestBed.inject(OperationLogStoreService);
      const flush = TestBed.inject(OperationWriteFlushService);
      const addTask = (title: string): string => {
        const tasks = injector.get(TaskService);
        store.dispatch(
          setActiveWorkContext({
            activeId: INBOX_PROJECT.id,
            activeType: WorkContextType.PROJECT,
          }),
        );
        return tasks.add(title);
      };

      try {
        await source.db.put(STORE_NAMES.CLIENT_ID, source.clientId, SINGLETON_KEY);
        await joining.db.put(STORE_NAMES.CLIENT_ID, joining.clientId, SINGLETON_KEY);
        const nowUtc = Date.parse('2026-12-30T12:00:00Z');
        spyOn(TestBed.inject(ServerClock), 'nowInterval').and.returnValue({
          lowerUtc: nowUtc,
          upperUtc: nowUtc,
        });

        await harness.restart(source);
        const remoteTaskId = await harness.as(source, async () => {
          store.dispatch(allDataWasLoaded());
          const taskId = addTask(remoteTitle);
          await flush.flushPendingWrites();
          return taskId;
        });
        expect(await harness.sync(source))
          .withContext(JSON.stringify(harness.events))
          .toBeTrue();
        const uploaded = harness.server.rows.map(({ op }) => op);
        expect(
          uploaded.map(({ actionType, entityId }) => [actionType, entityId]),
        ).toEqual([[ActionType.TASK_SHARED_ADD, remoteTaskId]]);

        const executePlan = async (
          taskId: string,
          previous: Awaited<ReturnType<OperationLogStoreService['getOpsAfterSeq']>>,
        ): Promise<void> => {
          expect(await log.getOpsAfterSeq(0)).toEqual(previous);
          expect(previous.map(({ op }) => [op.actionType, op.entityId])).toEqual([
            [ActionType.TASK_SHARED_ADD, remoteTaskId],
            [ActionType.TASK_SHARED_ADD, taskId],
          ]);
          expect(previous[0].op.id).toBe(uploaded[0].id);
          const lastSeq = await log.getLastSeq();
          const frontier = TestBed.inject(TabSeqFrontierService);
          const rebuildIncomplete = await log.isRawRebuildIncomplete();
          expect(lastSeq).toBeGreaterThan(0);
          expect(frontier.frontierSeq).toBe(lastSeq);
          expect(rebuildIncomplete).toBeFalse();

          const weekly = injector.get(WeeklyTaskService);
          const { week, rows } = await weekly.readOverview();
          expect(rows.find((row) => row.taskId === remoteTaskId)).toEqual(
            jasmine.objectContaining({ source: 'active', state: 'backlog' }),
          );
          const row = rows.find((candidate) => candidate.taskId === taskId);
          if (!row) throw new Error('Expected the new local task in the weekly overview');
          expect(row.source).toBe('active');
          expect(row.state).toBe('backlog');
          expect(row.availableActions).toContain('plan');

          const requestId = 'first-plan-after-remote-download';
          const { opId } = await weekly
            .executeActiveLifecycle({
              kind: 'plan',
              taskId,
              requestId,
              expectedToken: row.lifecycleToken,
              week,
            })
            .catch((error: unknown) => {
              const basis = TestBed.inject(WeeklyOpsFreshness).installedBasis;
              throw new Error(
                `First plan after SuperSync download: ${String(error)} ` +
                  `(installed=${basis !== null}, frontier=${frontier.frontierSeq}, ` +
                  `lastSeq=${lastSeq}, rebuildIncomplete=${rebuildIncomplete})`,
                { cause: error },
              );
            });

          const after = await log.getOpsAfterSeq(0);
          expect(after.length).toBe(previous.length + 1);
          expect(after.slice(0, previous.length)).toEqual(previous);
          const plan = after[previous.length]?.op;
          if (!plan) throw new Error('Expected the committed plan operation');
          expect(plan).toEqual(
            jasmine.objectContaining({
              id: opId,
              actionType: ActionType.TASK_SHARED_UPDATE,
              entityId: taskId,
              clientId: joining.clientId,
            }),
          );
          expect(extractActionPayload(plan.payload)['weeklyOutcome']).toEqual(
            jasmine.objectContaining({
              kind: 'plan',
              requestId,
              taskId,
              fields: jasmine.objectContaining({
                weeklyPlanning: jasmine.objectContaining({
                  assignment: { ...week, assignmentId: opId },
                }),
              }),
            }),
          );
          const planned = (await weekly.readOverview()).rows.find(
            (candidate) => candidate.taskId === taskId,
          );
          expect(planned?.state).toBe('planned');
        };

        await harness.restart(joining);
        const local = await harness.as(joining, async () => {
          store.dispatch(allDataWasLoaded());
          expect(await log.getOpsAfterSeq(0)).toEqual([]);
          expect(await joining.client.getLastServerSeq()).toBe(0);
          expect(TestBed.inject(WeeklyOpsFreshness).installedBasis).not.toBeNull();
          await TestBed.inject(OperationLogSyncService).forceDownloadRemoteState(
            joining.client,
          );
          expect(await joining.client.getLastServerSeq()).toBe(harness.server.latestSeq);
          expect((await log.getOpsAfterSeq(0)).map(({ op }) => op.id)).toEqual(
            uploaded.map(({ id }) => id),
          );

          const taskId = addTask(localTitle);
          await flush.flushPendingWrites();
          const previous = await log.getOpsAfterSeq(0);
          if (!restart) await executePlan(taskId, previous);
          return { taskId, previous };
        });

        if (restart) {
          await harness.restart(joining);
          await harness.as(joining, async () => {
            store.dispatch(allDataWasLoaded());
            await executePlan(local.taskId, local.previous);
          });
        }
      } finally {
        injector.destroy();
        joining.db.close();
        source.db.close();
        SyncFuzzHarness.dispose();
      }
    }, 15_000);
  }
});
