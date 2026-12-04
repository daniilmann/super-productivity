import type { EntityState } from '@ngrx/entity';
import type { Task } from '../../features/tasks/task.model';
import type { WeeklyPlanning } from '../../features/tasks/weekly-planning/weekly-task-state';
import { OP_LOG_SYNC_LOGGER } from '../core/sync-logger.adapter';
import type { ValidationResult } from '../core/types/sync.types';
import type { AppDataComplete } from '../model/model-config';
import { createValidAppData, createValidTask } from './state-validity-test-utils';
import { appDataValidators, validateAllData, validateFull } from './validation-fn';

const archives = ['archiveYoung', 'archiveOld'] as const;
const scopes = ['appData', 'task', ...archives] as const;
type Scope = (typeof scopes)[number];
type Slice = Exclude<Scope, 'appData'>;

const taskState = (data: AppDataComplete, slice: Slice): EntityState<Task> =>
  slice === 'task' ? data.task : data[slice].task;

const createV4Data = (): AppDataComplete => {
  const data = createValidAppData();
  for (const slice of ['task', ...archives] as const) {
    const state = taskState(data, slice);
    const archived = slice !== 'task';
    const task = createValidTask(slice, {
      created: 1_700_000_000_000,
      isDone: archived,
      ...(archived && { doneOn: 1_700_000_001_000 }),
    });
    state.ids = [task.id];
    state.entities = { [task.id]: task };
  }
  const inbox = data.project.entities['INBOX'];
  if (!inbox) throw new Error('Expected the INBOX project in the fixture');
  data.project.entities = { INBOX: { ...inbox, taskIds: ['task'] } };
  return data;
};

const patchTask = (
  data: AppDataComplete,
  slice: Slice,
  fields: Record<string, unknown>,
): void => {
  const state = taskState(data, slice);
  // The persisted input may contain fields the current TypeScript model rejects.
  state.entities[slice] = { ...state.entities[slice], ...fields } as Task;
};

const validateTasks = (
  data: AppDataComplete,
  scope: Scope,
): ValidationResult<EntityState<Task>> => {
  if (scope === 'task') return appDataValidators.task(data.task);
  const result =
    scope === 'appData' ? validateAllData(data) : appDataValidators[scope](data[scope]);
  return result.success ? { success: true, data: result.data.task } : result;
};

const knownPlanning: WeeklyPlanning = {
  format: 1,
  revision: {
    rank: { m: 1, idM: { clientId: 'local', opId: 'operation' }, a: 0, idA: null },
    origin: { clientId: 'local', opId: 'operation' },
    acceptedAtUtc: 1_700_000_001_000,
    cutoff: 'none',
  },
};

const unknownPlanning = (slice: Slice): object => ({
  format: 99,
  extension: { values: [null, 3, { text: 'synthetic marker', enabled: false }], slice },
});

const invalidPlanning = [
  ['format 1 without a revision', { format: 1 }],
  ['format 1 with an invalid revision', { ...knownPlanning, revision: [] }],
  ['null', null],
  ['an array', [{ format: 99 }]],
  ['a string format number', { ...knownPlanning, format: '99' }],
  ['a fractional format number', { ...knownPlanning, format: 1.5 }],
  ['a zero format number', { ...knownPlanning, format: 0 }],
  ['a missing format number', { revision: knownPlanning.revision }],
] as const;

describe('Weekly task validation', () => {
  beforeEach(() => {
    spyOn(OP_LOG_SYNC_LOGGER, 'log');
  });

  describe('unknown format acceptance', () => {
    for (const scope of scopes) {
      it(`accepts an opaque object and preserves its exact JSON through ${scope}`, () => {
        const data = createV4Data();
        const slice = scope === 'appData' ? 'task' : scope;
        const planning = unknownPlanning(slice);
        const expectedJson = JSON.stringify(planning);
        for (const part of ['task', ...archives] as const) {
          patchTask(data, part, {
            weeklyPlanning: part === slice ? planning : unknownPlanning(part),
          });
        }

        const result = validateTasks(data, scope);
        const rejectedTypes = result.success
          ? []
          : result.errors.map(({ path, expected }) => {
              if (path.endsWith('.weeklyPlanning.format') && expected === '1') {
                return 'weeklyPlanning.format expected literal 1';
              }
              if (path.endsWith('.weeklyPlanning.revision')) {
                return 'weeklyPlanning.revision expected a revision object';
              }
              return 'other validation error';
            });
        expect(result.success).withContext(rejectedTypes.join(', ')).toBeTrue();
        if (result.success) {
          expect(
            JSON.stringify(result.data.entities[slice]?.weeklyPlanning) === expectedJson,
          )
            .withContext('expected identical weekly JSON in the validation result')
            .toBeTrue();
          expect(
            JSON.stringify(taskState(data, slice).entities[slice]?.weeklyPlanning) ===
              expectedJson,
          )
            .withContext('expected identical weekly JSON in the input')
            .toBeTrue();
        }
      });
    }
  });

  describe('archive-only corruption', () => {
    for (const slice of archives) {
      it(`rejects an invalid format 1 revision in ${slice} during full validation`, () => {
        const data = createV4Data();
        expect(validateFull(data).isValid).toBeTrue();
        patchTask(data, slice, { weeklyPlanning: { format: 1 } });

        expect(appDataValidators.task(data.task).success).toBeTrue();
        expect(validateFull(data).isValid).toBeFalse();
      });
    }
  });

  describe('weekly task validation compatibility and error detection', () => {
    for (const scope of scopes) {
      const slice = scope === 'appData' ? 'task' : scope;

      it(`accepts v4 without adding weekly fields through ${scope}`, () => {
        const data = createV4Data();
        const result = validateTasks(data, scope);
        expect(result.success).toBeTrue();
        if (result.success) {
          const task = result.data.entities[slice];
          expect(task).toBeDefined();
          expect(
            task !== undefined &&
              ['weeklyPlanning', 'weeklyReturnNotes', 'weeklyFieldOrigins'].every(
                (field) => !Object.hasOwn(task, field),
              ),
          )
            .withContext('expected the weekly fields to remain absent')
            .toBeTrue();
        }
      });

      it(`accepts the strict format 1 through ${scope}`, () => {
        const data = createV4Data();
        patchTask(data, slice, { weeklyPlanning: knownPlanning });
        expect(validateTasks(data, scope).success).toBeTrue();
      });

      for (const [label, planning] of invalidPlanning) {
        it(`rejects ${label} through ${scope}`, () => {
          const data = createV4Data();
          patchTask(data, slice, { weeklyPlanning: planning });
          expect(validateTasks(data, scope).success).toBeFalse();
        });
      }

      it(`detects an invalid task title beside an opaque object through ${scope}`, () => {
        const data = createV4Data();
        patchTask(data, slice, { weeklyPlanning: unknownPlanning(slice), title: 7 });

        const result = validateTasks(data, scope);
        expect(result.success).toBeFalse();
        expect(
          !result.success &&
            result.errors.some(
              ({ path, expected }) => path.endsWith('.title') && expected === 'string',
            ),
        )
          .withContext('expected a string validation error for the task title')
          .toBeTrue();
      });
    }

    it('detects an independent project relationship error beside an opaque archive object', () => {
      const data = createV4Data();
      patchTask(data, 'archiveYoung', {
        weeklyPlanning: unknownPlanning('archiveYoung'),
      });
      const inbox = data.project.entities['INBOX'];
      if (!inbox) throw new Error('Expected the INBOX project in the fixture');
      data.project.entities = { INBOX: { ...inbox, taskIds: ['missing'] } };

      const result = validateFull(data);
      expect(result.isValid).toBeFalse();
      expect(result.crossModelError === 'Missing task data for project')
        .withContext('expected a project relationship error')
        .toBeTrue();
    });
  });
});
