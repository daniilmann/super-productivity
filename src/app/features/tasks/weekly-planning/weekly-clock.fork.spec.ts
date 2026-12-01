import { classifyCutoff } from './week-calendar';
import { WeeklyClock } from './weekly-clock';

interface ClockSource {
  wallNow: () => number;
  monotonicNow: () => number;
}

interface UtcInterval {
  lowerUtc: number;
  upperUtc: number;
}

interface WeeklyClockContract {
  startMeasurement(): object;
  observe(serverTime: number | undefined, started: object): void;
  invalidate(): void;
  nowInterval(): UtcInterval | undefined;
}

type WeeklyClockConstructor = new (source: ClockSource) => WeeklyClockContract;

// Keep the RED import subject to the contract once the module exists.
const ClockUnderTest =
  WeeklyClock satisfies WeeklyClockConstructor as WeeklyClockConstructor;

const SERVER_UTC = Date.parse('2027-01-03T21:00:00Z');

describe('WeeklyClock.nowInterval', () => {
  let wall: number;
  let monotonic: number;
  let clock: WeeklyClockContract;

  const advance = (ms: number): void => {
    wall += ms;
    monotonic += ms;
  };

  const observeAt = (serverTime: number): void => {
    const started = clock.startMeasurement();
    clock.observe(serverTime, started);
  };

  beforeEach(() => {
    wall = SERVER_UTC + 30_000;
    monotonic = 10_000;
    clock = new ClockUnderTest({ wallNow: () => wall, monotonicNow: () => monotonic });
  });

  it('has no interval on a cold start or while the first measurement is pending', () => {
    expect(clock.nowInterval()).toBeUndefined();

    clock.startMeasurement();
    advance(100);

    expect(clock.nowInterval()).toBeUndefined();
    expect(clock.nowInterval()).toBeUndefined();
  });

  it('projects from the response using the full RTT, accumulated drift and stamp resolution', () => {
    const started = clock.startMeasurement();
    advance(2_000);
    clock.observe(SERVER_UTC, started);
    advance(3_000);

    // At 200 ppm, the 5,000 ms since request start contributes 1 ms of drift.
    // The stamp contributes another 1 ms. The oldest possible stamp adds all of RTT.
    expect(clock.nowInterval()).toEqual({
      lowerUtc: SERVER_UTC + 2_998,
      upperUtc: SERVER_UTC + 5_002,
    });
  });

  it('includes the 1 ms stamp resolution at zero RTT and zero age', () => {
    observeAt(SERVER_UTC);

    expect(clock.nowInterval()).toEqual({
      lowerUtc: SERVER_UTC - 1,
      upperUtc: SERVER_UTC + 1,
    });
  });

  it('reads a fresh interval without writing or renewing the sample', () => {
    observeAt(SERVER_UTC);
    advance(299_999);
    const setItem = spyOn(Storage.prototype, 'setItem');
    const add = spyOn(IDBObjectStore.prototype, 'add');
    const put = spyOn(IDBObjectStore.prototype, 'put');

    expect(clock.nowInterval()).toBeDefined();
    expect(setItem).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();

    advance(2);
    expect(clock.nowInterval()).toBeUndefined();
  });

  it('includes a sample aged exactly five minutes and expires it one millisecond later', () => {
    observeAt(SERVER_UTC);
    advance(300_000);

    expect(clock.nowInterval()).toEqual({
      lowerUtc: SERVER_UTC + 299_939,
      upperUtc: SERVER_UTC + 300_061,
    });

    advance(1);
    expect(clock.nowInterval()).toBeUndefined();
  });

  it('counts sample age from the response even when the request took time', () => {
    const started = clock.startMeasurement();
    advance(2_000);
    clock.observe(SERVER_UTC, started);
    advance(300_000);

    expect(clock.nowInterval()).toBeDefined();
    advance(1);
    expect(clock.nowInterval()).toBeUndefined();
  });

  [1_999, 2_000].forEach((rtt) => {
    it(`accepts a response with RTT of ${String(rtt)} ms`, () => {
      observeAt(SERVER_UTC - 10_000);
      const started = clock.startMeasurement();
      advance(rtt);
      clock.observe(SERVER_UTC, started);

      expect(clock.nowInterval()?.lowerUtc).toBeGreaterThan(SERVER_UTC - 3);
    });
  });

  it('withdraws the estimate when the next RTT is one millisecond over the limit', () => {
    observeAt(SERVER_UTC);
    const started = clock.startMeasurement();
    advance(2_001);
    clock.observe(SERVER_UTC + 2_001, started);

    expect(clock.nowInterval()).toBeUndefined();
  });

  [0, 2_000].forEach((outboundMs) => {
    it(`covers one-way latency with ${String(outboundMs)} ms on the outbound leg`, () => {
      const started = clock.startMeasurement();
      advance(outboundMs);
      const returnMs = 2_000 - outboundMs;
      advance(returnMs);
      clock.observe(SERVER_UTC, started);

      const interval = clock.nowInterval();
      if (interval === undefined) {
        throw new Error('Expected a fresh UTC interval');
      }
      expect(interval.lowerUtc).toBeLessThanOrEqual(SERVER_UTC + returnMs);
      expect(interval.upperUtc).toBeGreaterThanOrEqual(SERVER_UTC + returnMs);
    });
  });

  [
    { serverTime: undefined, label: 'missing' },
    { serverTime: Number.NaN, label: 'NaN' },
    { serverTime: Number.POSITIVE_INFINITY, label: 'infinite' },
  ].forEach(({ serverTime, label }) => {
    it(`withdraws an otherwise fresh interval when the next serverTime is ${label}`, () => {
      observeAt(SERVER_UTC);
      advance(20);
      expect(clock.nowInterval()).toBeDefined();

      const started = clock.startMeasurement();
      advance(20);
      clock.observe(serverTime, started);

      expect(clock.nowInterval()).toBeUndefined();
    });
  });

  it('revokes the sample after wall rollback even if the wall clock is corrected', () => {
    observeAt(SERVER_UTC);
    advance(100);
    expect(clock.nowInterval()).toBeDefined();

    wall -= 60_000;
    expect(clock.nowInterval()).toBeUndefined();

    wall += 60_000;
    expect(clock.nowInterval()).toBeUndefined();
  });

  it('rejects a response when wall and monotonic elapsed time diverge during the request', () => {
    observeAt(SERVER_UTC);
    const started = clock.startMeasurement();
    advance(100);
    wall += 60_000;
    clock.observe(SERVER_UTC + 100, started);

    expect(clock.nowInterval()).toBeUndefined();
  });

  it('uses the newly observed estimate after the server changes its estimate', () => {
    observeAt(SERVER_UTC - 60_000);
    const prior = clock.nowInterval();
    if (prior === undefined) {
      throw new Error('Expected the first UTC interval');
    }
    expect(classifyCutoff(prior, SERVER_UTC)).toBe('before');

    advance(100);
    observeAt(SERVER_UTC + 60_000);

    expect(clock.nowInterval()).toEqual({
      lowerUtc: SERVER_UTC + 59_999,
      upperUtc: SERVER_UTC + 60_001,
    });
  });

  it('stays unavailable across suspend and resume until a response measured after revocation', () => {
    observeAt(SERVER_UTC);
    const beforeSuspend = clock.startMeasurement();
    advance(10);
    expect(clock.nowInterval()).toBeDefined();

    clock.invalidate(); // Suspend.
    expect(clock.nowInterval()).toBeUndefined();
    advance(100);
    clock.invalidate(); // Resume, even when both clocks advanced equally.
    expect(clock.nowInterval()).toBeUndefined();

    clock.observe(SERVER_UTC + 110, beforeSuspend);
    expect(clock.nowInterval()).toBeUndefined();

    observeAt(SERVER_UTC + 110);
    expect(clock.nowInterval()).toEqual({
      lowerUtc: SERVER_UTC + 109,
      upperUtc: SERVER_UTC + 111,
    });
  });

  it('classifies a cutoff on either closed endpoint of the measured interval', () => {
    observeAt(SERVER_UTC);
    const interval = clock.nowInterval();
    if (interval === undefined) {
      throw new Error('Expected a fresh UTC interval');
    }

    expect(classifyCutoff(interval, SERVER_UTC + 2)).toBe('before');
    expect(classifyCutoff(interval, SERVER_UTC + 1)).toBe('uncertain');
    expect(classifyCutoff(interval, SERVER_UTC)).toBe('uncertain');
    expect(classifyCutoff(interval, SERVER_UTC - 1)).toBe('atOrAfter');
    expect(classifyCutoff(interval, SERVER_UTC - 2)).toBe('atOrAfter');
  });
});
