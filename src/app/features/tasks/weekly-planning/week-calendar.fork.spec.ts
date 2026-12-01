import { classifyCutoff, getWeekBounds } from './week-calendar';

const MONDAY = 1;

describe('getWeekBounds', () => {
  const berlin = { zone: 'Europe/Berlin', weekStart: MONDAY };
  const moscow = { zone: 'Europe/Moscow', weekStart: MONDAY };

  [
    {
      hours: 167,
      now: '2026-03-29T12:00:00Z',
      start: '2026-03-22T23:00:00Z',
      end: '2026-03-29T22:00:00Z',
      endDate: '2026-03-30',
    },
    {
      hours: 169,
      now: '2026-10-25T12:00:00Z',
      start: '2026-10-18T22:00:00Z',
      end: '2026-10-25T23:00:00Z',
      endDate: '2026-10-26',
    },
  ].forEach(({ hours, now, start, end, endDate }) => {
    it(`spans ${String(hours)} hours over the Berlin offset change`, () => {
      const bounds = getWeekBounds(Date.parse(now), berlin);

      expect(bounds).toEqual({
        startUtc: Date.parse(start),
        endUtc: Date.parse(end),
        endDate,
        zone: berlin.zone,
      });
      expect(bounds.endUtc - bounds.startUtc).toBe(hours * 3_600_000);
    });
  });

  it('switches weeks at the exact Moscow cutoff across New Year', () => {
    const cutoff = Date.parse('2027-01-03T21:00:00Z');

    expect(getWeekBounds(cutoff - 1, moscow)).toEqual({
      startUtc: Date.parse('2026-12-27T21:00:00Z'),
      endUtc: cutoff,
      endDate: '2027-01-04',
      zone: moscow.zone,
    });

    const nextWeek = {
      startUtc: cutoff,
      endUtc: Date.parse('2027-01-10T21:00:00Z'),
      endDate: '2027-01-11',
      zone: moscow.zone,
    };
    expect(getWeekBounds(cutoff, moscow)).toEqual(nextWeek);
    expect(getWeekBounds(cutoff + 1, moscow)).toEqual(nextWeek);
  });

  it('uses the supplied zone to select the week for the same UTC instant', () => {
    const nowUtc = Date.parse('2027-01-03T22:00:00Z');
    const newYork = { zone: 'America/New_York', weekStart: MONDAY };

    expect(getWeekBounds(nowUtc, moscow)).toEqual({
      startUtc: Date.parse('2027-01-03T21:00:00Z'),
      endUtc: Date.parse('2027-01-10T21:00:00Z'),
      endDate: '2027-01-11',
      zone: moscow.zone,
    });
    expect(getWeekBounds(nowUtc, newYork)).toEqual({
      startUtc: Date.parse('2026-12-28T05:00:00Z'),
      endUtc: Date.parse('2027-01-04T05:00:00Z'),
      endDate: '2027-01-04',
      zone: newYork.zone,
    });
  });

  it('uses the first valid instant when Moscow skips Monday midnight', () => {
    // On 1916-07-03 the local clock advances directly to 00:01:02.
    const cutoff = Date.parse('1916-07-02T21:29:43Z');

    expect(getWeekBounds(cutoff - 1, moscow)).toEqual({
      startUtc: Date.parse('1916-06-25T21:29:43Z'),
      endUtc: cutoff,
      endDate: '1916-07-03',
      zone: moscow.zone,
    });
    expect(getWeekBounds(cutoff, moscow)).toEqual({
      startUtc: cutoff,
      endUtc: Date.parse('1916-07-09T21:28:41Z'),
      endDate: '1916-07-10',
      zone: moscow.zone,
    });
  });

  it('uses the first occurrence when Moscow repeats Monday midnight', () => {
    // Both instants on 1918-09-16 have the local wall time 00:00:00.
    const firstMidnight = Date.parse('1918-09-15T19:28:41Z');
    const secondMidnight = Date.parse('1918-09-15T20:28:41Z');

    expect(getWeekBounds(firstMidnight - 1, moscow)).toEqual({
      startUtc: Date.parse('1918-09-08T19:28:41Z'),
      endUtc: firstMidnight,
      endDate: '1918-09-16',
      zone: moscow.zone,
    });

    const nextWeek = {
      startUtc: firstMidnight,
      endUtc: Date.parse('1918-09-22T20:28:41Z'),
      endDate: '1918-09-23',
      zone: moscow.zone,
    };
    expect(getWeekBounds(firstMidnight, moscow)).toEqual(nextWeek);
    expect(getWeekBounds(secondMidnight, moscow)).toEqual(nextWeek);
  });
});

describe('classifyCutoff', () => {
  const cutoff = Date.parse('2027-01-03T21:00:00Z');

  (
    [
      [-1, -1, 'before'],
      [0, 0, 'atOrAfter'],
      [1, 1, 'atOrAfter'],
      [-2, -1, 'before'],
      [-1, 0, 'uncertain'],
      [-1, 1, 'uncertain'],
      [0, 1, 'atOrAfter'],
    ] as const
  ).forEach(([lowerOffset, upperOffset, expected]) => {
    it(`classifies the closed interval [${String(lowerOffset)}, ${String(upperOffset)}] ms relative to cutoff as ${expected}`, () => {
      expect(
        classifyCutoff(
          { lowerUtc: cutoff + lowerOffset, upperUtc: cutoff + upperOffset },
          cutoff,
        ),
      ).toBe(expected);
    });
  });
});
