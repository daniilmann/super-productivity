import type { LwwUpdateMode } from '../../../op-log/core/operation.types';
import type { Task } from '../task.model';
import { getWeekBounds } from './week-calendar';
import { mergeWeeklyTaskLww } from './weekly-task-merge';
import {
  getLastReturn,
  getWeeklyState,
  getWeeklyToken,
  prepareWeeklyTransition,
  type WeeklyOperation,
  type WeeklyPlanning,
} from './weekly-task-state';
import { readFormatOnePlanningForTest } from './weekly-task-test-fixtures';

type DatePair = Readonly<{ doneOn: number | null; wontDoOn: number | null }>;

interface DoneDateOrigin {
  readonly taskId: string;
  readonly revision: WeeklyPlanning['revision'];
  readonly original: DatePair;
  readonly accepted: DatePair;
  readonly edit: WeeklyOperation;
  readonly sequence: number;
}

type CapturedTask = Task & {
  weeklyFieldOrigins?: Task['weeklyFieldOrigins'] & { doneDate?: DoneDateOrigin };
};
type WeeklyTask = CapturedTask & { weeklyPlanning: WeeklyPlanning };

const calendar = { zone: 'Europe/Moscow', weekStart: 1 };
const cutoff = Date.parse('2027-01-03T21:00:00Z');
const terminalAt = cutoff - 60_000;
const correctedAt = cutoff + 120_000;
const deliveredAt = cutoff + 600_000;
const x = { assignmentId: 'x', ...getWeekBounds(terminalAt, calendar) };
const t0Bounds = getWeekBounds(x.startUtc - 1, calendar);
const t0 = {
  assignmentId: 't0',
  endUtc: t0Bounds.endUtc,
  endDate: t0Bounds.endDate,
  zone: t0Bounds.zone,
};
const t0Note = {
  noteId: 't0-note',
  revision: { clientId: 'note-device', opId: 'annotate-t0' },
  reason: 'Reason for the previous return',
};
const planX = { clientId: 'plan-device', opId: 'select-x' };
const planned: WeeklyTask = {
  id: 'task-x',
  title: 'Synthetic weekly task',
  projectId: '',
  created: t0.endUtc - 86_400_000,
  isDone: false,
  tagIds: [],
  subTaskIds: [],
  attachments: [],
  timeSpentOnDay: {},
  timeSpent: 0,
  timeEstimate: 0,
  weeklyPlanning: {
    format: 1,
    revision: {
      rank: { m: 1, idM: planX, a: 0, idA: null },
      origin: planX,
      acceptedAtUtc: x.startUtc,
      cutoff: 'none',
    },
    assignment: x,
    lastReturn: t0,
  },
  weeklyReturnNotes: { t0: t0Note },
};

const at = (nowUtc: number): Parameters<typeof getWeeklyState>[1] => ({
  nowUtc,
  interval: { lowerUtc: nowUtc, upperUtc: nowUtc },
});

const branch = (
  intent: Parameters<typeof prepareWeeklyTransition>[1],
  operation: WeeklyOperation,
  nowUtc: number,
): WeeklyTask => {
  const result = prepareWeeklyTransition(planned, intent, {
    operation,
    requestId: `request-${operation.opId}`,
    kind: 'manual',
    time: at(nowUtc),
    expectedToken: getWeeklyToken(planned, 'active'),
  });
  if (!result.ok || !result.value.fields.weeklyPlanning) {
    throw new Error('Expected a captured weekly branch');
  }
  const { isDone, doneOn, wontDoOn, weeklyPlanning } = result.value.fields;
  return {
    ...planned,
    isDone,
    doneOn: doneOn ?? undefined,
    wontDoOn: wontDoOn ?? undefined,
    weeklyPlanning,
  };
};

const closed = branch(
  { kind: 'close' },
  { clientId: 'terminal', opId: 'close-x' },
  terminalAt,
);
const cancelled = branch(
  { kind: 'cancel', reason: 'Synthetic cancellation reason' },
  { clientId: 'terminal', opId: 'cancel-x' },
  terminalAt,
);
const plannedY = branch(
  { kind: 'plan', week: getWeekBounds(cutoff, calendar) },
  { clientId: 'y-device', opId: 'select-y' },
  cutoff,
);
const editA = { clientId: 'edit-z', opId: 'edit-z' };
const editB = { clientId: 'edit-a', opId: 'edit-a' };

const pairOf = (task: Task): DatePair => ({
  doneOn: task.doneOn ?? null,
  wontDoOn: task.wontDoOn ?? null,
});

const edited = (
  original: WeeklyTask,
  doneOn: number,
  edit: WeeklyOperation,
  sequence: number,
): WeeklyTask => {
  const accepted = { doneOn, wontDoOn: original.wontDoOn === undefined ? null : doneOn };
  return {
    ...original,
    doneOn,
    wontDoOn: accepted.wontDoOn ?? undefined,
    weeklyFieldOrigins: {
      doneDate: {
        taskId: original.id,
        revision: original.weeklyPlanning.revision,
        original: pairOf(original),
        accepted,
        edit,
        sequence,
      },
    },
  };
};

// The merge sees the decoded TASK fields. Undefined here represents an explicit clear.
const changesFor = (incoming: WeeklyTask, mode: LwwUpdateMode): Partial<CapturedTask> =>
  mode === 'replace'
    ? incoming
    : {
        id: incoming.id,
        isDone: incoming.isDone,
        doneOn: incoming.doneOn,
        wontDoOn: incoming.wontDoOn,
        weeklyPlanning: incoming.weeklyPlanning,
        ...(incoming.weeklyFieldOrigins && {
          weeklyFieldOrigins: incoming.weeklyFieldOrigins,
        }),
      };

const deliver = (
  current: CapturedTask,
  incoming: WeeklyTask,
  mode: LwwUpdateMode,
): CapturedTask => {
  const result = mergeWeeklyTaskLww(current, changesFor(incoming, mode), mode);
  if (!result.ok) throw new Error(`Expected a merged TASK, got ${result.error}`);
  // Replace receives a full TASK row. Patch applies the returned changes to the current row.
  return mode === 'replace'
    ? (result.value as CapturedTask)
    : { ...current, ...result.value };
};

const expectOutcome = (row: CapturedTask, winner: WeeklyTask): void => {
  expect(row.isDone).toBe(winner.isDone);
  expect(pairOf(row)).toEqual(pairOf(winner));
  expect(row.weeklyPlanning).toEqual(winner.weeklyPlanning);
  expect(row.weeklyReturnNotes).toEqual(winner.weeklyReturnNotes);
  expect(row.weeklyFieldOrigins?.doneDate).toEqual(winner.weeklyFieldOrigins?.doneDate);
};

describe('LWW reconciliation of a captured analytics date edit', () => {
  beforeEach(() => {
    spyOn(Date, 'now').and.returnValue(deliveredAt);
  });

  for (const mode of ['patch', 'replace'] as const) {
    describe(mode, () => {
      for (const [state, terminal] of [
        ['closed', closed],
        ['cancelled', cancelled],
      ] as const) {
        const correction = edited(terminal, correctedAt, editA, 1);

        for (const order of ['terminal first', 'correction first'] as const) {
          it(`keeps the proven ${state} date across the cutoff with ${order} and on repeat`, () => {
            const [current, incoming] =
              order === 'terminal first'
                ? [terminal, correction]
                : [correction, terminal];
            const row = deliver(current, incoming, mode);
            expectOutcome(row, correction);
            expect(row.weeklyPlanning).toEqual(terminal.weeklyPlanning);
            const planning = readFormatOnePlanningForTest(row.weeklyPlanning);
            expect(planning?.revision.cutoff).toBe('before');
            expect(planning?.revision.acceptedAtUtc).toBe(terminalAt);
            expect(planning?.cancellation).toEqual(terminal.weeklyPlanning.cancellation);
            expect(getWeeklyState(row, at(deliveredAt))).toBe(state);
            expect(getLastReturn(row, at(deliveredAt))).toEqual({
              ...t0,
              reason: t0Note.reason,
            });
            expectOutcome(
              deliver(deliver(row, incoming, mode), current, mode),
              correction,
            );
          });
        }

        it(`keeps the original pair and proof when the ${state} correction itself is repeated`, () => {
          const row = deliver(correction, correction, mode);
          expectOutcome(row, correction);
          expect(row.weeklyFieldOrigins?.doneDate?.original).toEqual({
            doneOn: terminalAt,
            wontDoOn: state === 'cancelled' ? terminalAt : null,
          });
        });
      }

      const correction = edited(cancelled, correctedAt, editA, 1);
      const laterCorrection = edited(cancelled, cutoff, editB, 2);
      const concurrentCorrection = edited(
        cancelled,
        cutoff,
        { clientId: 'é-device', opId: 'edit-e' },
        1,
      );

      for (const [rule, winner] of [
        ['edit sequence', laterCorrection],
        ['byte order at equal edit sequence', concurrentCorrection],
      ] as const) {
        for (const order of ['loser first', 'winner first'] as const) {
          it(`chooses by ${rule} with ${order} and on repeat`, () => {
            const [current, incoming] =
              order === 'loser first' ? [correction, winner] : [winner, correction];
            const row = deliver(current, incoming, mode);
            expectOutcome(row, winner);
            expect(row.weeklyFieldOrigins?.doneDate?.original).toEqual(pairOf(cancelled));
            expectOutcome(deliver(deliver(row, incoming, mode), current, mode), winner);
          });
        }
      }

      const origin = correction.weeklyFieldOrigins?.doneDate;
      if (!origin) throw new Error('Expected date edit evidence in the fixture');

      const rejected: readonly [description: string, incoming: WeeklyTask][] = [
        ['without evidence', { ...correction, weeklyFieldOrigins: undefined }],
        [
          'with a different cancellation reason',
          {
            ...correction,
            weeklyPlanning: {
              ...cancelled.weeklyPlanning,
              cancellation: { transitionId: 'cancel-x', reason: 'A different reason' },
            },
          },
        ],
        [
          'with evidence from a different revision of the same rank',
          {
            ...correction,
            weeklyFieldOrigins: {
              doneDate: {
                ...origin,
                revision: { ...origin.revision, acceptedAtUtc: terminalAt - 1 },
              },
            },
          },
        ],
        [
          'with evidence for a different task',
          {
            ...correction,
            weeklyFieldOrigins: { doneDate: { ...origin, taskId: 'task-y' } },
          },
        ],
        [
          'with evidence for a different original pair',
          {
            ...correction,
            weeklyFieldOrigins: {
              doneDate: {
                ...origin,
                original: { doneOn: terminalAt - 1, wontDoOn: terminalAt - 1 },
              },
            },
          },
        ],
        [
          'with evidence for a different accepted pair',
          {
            ...correction,
            weeklyFieldOrigins: {
              doneDate: {
                ...origin,
                accepted: { doneOn: correctedAt + 1, wontDoOn: correctedAt + 1 },
              },
            },
          },
        ],
        [
          'with evidence that would turn a cancellation into a completion',
          {
            ...correction,
            wontDoOn: undefined,
            weeklyFieldOrigins: {
              doneDate: { ...origin, accepted: { doneOn: correctedAt, wontDoOn: null } },
            },
          },
        ],
      ];

      for (const [description, incoming] of rejected) {
        it(`rejects changed dates ${description}`, () => {
          const before = structuredClone(cancelled);
          expect(mergeWeeklyTaskLww(cancelled, changesFor(incoming, mode), mode)).toEqual(
            {
              ok: false,
              error: 'rankConflict',
            },
          );
          expect(cancelled).toEqual(before);
        });
      }

      for (const order of ['terminal first', 'new plan first'] as const) {
        it(`preserves the whole higher-ranked plan with ${order} and on repeat`, () => {
          const [current, incoming] =
            order === 'terminal first' ? [correction, plannedY] : [plannedY, correction];
          const row = deliver(current, incoming, mode);
          expectOutcome(row, plannedY);
          expect(
            readFormatOnePlanningForTest(row.weeklyPlanning)?.cancellation,
          ).toBeUndefined();
          expect(getWeeklyState(row, at(deliveredAt))).toBe('planned');
          expect(getLastReturn(row, at(deliveredAt))).toEqual({
            assignmentId: x.assignmentId,
            endUtc: x.endUtc,
            endDate: x.endDate,
            zone: x.zone,
          });
          expectOutcome(deliver(deliver(row, incoming, mode), current, mode), plannedY);
        });
      }
    });
  }
});
