import type { WeeklyTaskOverviewQuery } from '@super-productivity/plugin-api';
import { DEFAULT_TASK } from '../features/tasks/task.model';
import {
  projectWeeklyOverview,
  type WeeklyOverviewSources,
} from '../features/tasks/weekly-planning/weekly-task-overview';
import { createWeeklyOverviewTokenEncoder } from '../features/tasks/weekly-planning/weekly-overview-token';
import { parseWeeklyOverviewQuery } from './weekly-task-port';

describe('parseWeeklyOverviewQuery', () => {
  const taskId = 'task-id';
  const nowUtc = Date.parse('2026-12-30T12:00:00Z');
  const sources: WeeklyOverviewSources = {
    active: { ids: [], entities: {}, isDataLoaded: true },
    young: {
      ids: [taskId],
      entities: {
        [taskId]: {
          ...DEFAULT_TASK,
          id: taskId,
          projectId: 'project',
          isDone: true,
          doneOn: nowUtc,
        },
      },
    },
    old: { ids: [], entities: {} },
    archiveReadUnderLock: true,
    time: { nowUtc, interval: { lowerUtc: nowUtc, upperUtc: nowUtc } },
  };

  const cases: {
    description: string;
    query: WeeklyTaskOverviewQuery;
    expectedQuery: WeeklyTaskOverviewQuery;
  }[] = [
    { description: 'an empty query', query: {}, expectedQuery: {} },
    {
      description: 'an explicitly undefined restoreTaskId',
      query: { restoreTaskId: undefined },
      expectedQuery: {},
    },
    {
      description: 'a string restoreTaskId',
      query: { restoreTaskId: taskId },
      expectedQuery: { restoreTaskId: taskId },
    },
  ];

  for (const { description, query, expectedQuery } of cases) {
    it(`projects the overview for ${description}`, async () => {
      const parsed = parseWeeklyOverviewQuery(structuredClone(query));
      expect(Object.entries(parsed)).toEqual(Object.entries(expectedQuery));

      const overview = await projectWeeklyOverview(
        sources,
        parsed,
        true,
        createWeeklyOverviewTokenEncoder(),
      );

      expect(overview.rows.map((row) => row.taskId)).toEqual([taskId]);
      expect(overview.restorePreview).toEqual(
        expectedQuery.restoreTaskId === undefined
          ? undefined
          : jasmine.objectContaining({
              ok: true,
              value: jasmine.objectContaining({
                rootId: taskId,
                participantIds: [taskId],
              }),
            }),
      );
    });
  }
});
