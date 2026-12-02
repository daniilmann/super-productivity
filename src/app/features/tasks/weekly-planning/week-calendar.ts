export interface WeekCalendarConfig {
  zone: string;
  /** Day of the week using Date numbering (0 = Sunday, 6 = Saturday). */
  weekStart: number;
}

export interface WeekBounds {
  startUtc: number;
  endUtc: number;
  endDate: string;
  zone: string;
}

export const getProductWeek = (nowUtc: number): WeekBounds =>
  getWeekBounds(nowUtc, { zone: 'Europe/Moscow', weekStart: 1 });

const DAYS_PER_WEEK = 7;
const DAY_MS = 86_400_000;

const getUtcOffset = (formatter: Intl.DateTimeFormat, utc: number): number => {
  const offset = formatter
    .formatToParts(utc)
    .find((part) => part.type === 'timeZoneName');
  if (offset?.value === 'GMT') {
    return 0;
  }

  // Historical IANA offsets can include seconds.
  const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(offset?.value ?? '');
  if (!match) {
    throw new RangeError('Unable to read the calendar time zone offset');
  }
  const [, sign, hours, minutes, seconds = '0'] = match;
  const hoursInSeconds = Number(hours) * 3_600;
  const minutesInSeconds = Number(minutes) * 60;
  const offsetSeconds = hoursInSeconds + minutesInSeconds + Number(seconds);
  return (sign === '-' ? -offsetSeconds : offsetSeconds) * 1_000;
};

// Calendar dates are represented with UTC fields so date arithmetic ignores device TZ.
const addCalendarDays = (calendarDate: number, days: number): number => {
  const date = new Date(calendarDate);
  return date.setUTCDate(date.getUTCDate() + days);
};

const resolveMidnight = (formatter: Intl.DateTimeFormat, midnight: number): number => {
  // Sample on both sides of the possible midnight instants to get the offsets
  // in effect before and after a transition near the start of the day.
  const before = midnight - getUtcOffset(formatter, midnight - DAY_MS);
  const after = midnight - getUtcOffset(formatter, midnight + DAY_MS);
  let earlier = Math.min(before, after);
  let later = Math.max(before, after);
  if (earlier + getUtcOffset(formatter, earlier) === midnight) {
    return earlier;
  }
  if (later + getUtcOffset(formatter, later) === midnight) {
    return later;
  }

  // A forward jump skipped midnight. The candidates bracket the transition.
  while (later - earlier > 1) {
    const middle = earlier + Math.floor((later - earlier) / 2);
    if (middle + getUtcOffset(formatter, middle) < midnight) {
      earlier = middle;
    } else {
      later = middle;
    }
  }
  return later;
};

export const getWeekBounds = (
  nowUtc: number,
  { zone, weekStart }: WeekCalendarConfig,
): WeekBounds => {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    timeZoneName: 'longOffset',
  });
  const localNow = new Date(nowUtc + getUtcOffset(formatter, nowUtc));
  const daysSinceWeekStart =
    (localNow.getUTCDay() - weekStart + DAYS_PER_WEEK) % DAYS_PER_WEEK;
  const localMidnight = localNow.setUTCHours(0, 0, 0, 0);
  const start = addCalendarDays(localMidnight, -daysSinceWeekStart);
  const end = addCalendarDays(start, DAYS_PER_WEEK);
  let startUtc = resolveMidnight(formatter, start);
  let endUtc = resolveMidnight(formatter, end);

  // A rollback across midnight can show the previous week's date after the cutoff.
  if (nowUtc >= endUtc) {
    startUtc = endUtc;
    endUtc = resolveMidnight(formatter, addCalendarDays(end, DAYS_PER_WEEK));
  }

  const [endDate] = new Date(endUtc + getUtcOffset(formatter, endUtc))
    .toISOString()
    .split('T');
  return { startUtc, endUtc, endDate, zone };
};

export const classifyCutoff = (
  { lowerUtc, upperUtc }: { lowerUtc: number; upperUtc: number },
  endUtc: number,
): 'before' | 'atOrAfter' | 'uncertain' => {
  if (upperUtc < endUtc) {
    return 'before';
  }
  if (lowerUtc >= endUtc) {
    return 'atOrAfter';
  }
  return 'uncertain';
};
