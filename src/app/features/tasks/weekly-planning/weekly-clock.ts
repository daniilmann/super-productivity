interface ClockSource {
  wallNow: () => number;
  monotonicNow: () => number;
}

interface ClockReading {
  wall: number;
  monotonic: number;
}

interface ServerSample {
  serverUtc: number;
  received: ClockReading;
  rtt: number;
}

export interface UtcInterval {
  lowerUtc: number;
  upperUtc: number;
}

// Candidate limits pending validation against a live SuperSync server and device sleep.
const MAX_SAMPLE_AGE_MS = 300_000;
const MAX_RTT_MS = 2_000;
const DRIFT_PER_MS = 200 / 1_000_000;
const TIMESTAMP_RESOLUTION_MS = 1;
const MAX_DATE_MS = 8_640_000_000_000_000;

const clockAllowance = (elapsed: number): number => {
  const drift = elapsed * DRIFT_PER_MS;
  return TIMESTAMP_RESOLUTION_MS + drift;
};

const clocksAgree = (earlier: ClockReading, later: ClockReading): boolean => {
  const wallElapsed = later.wall - earlier.wall;
  const monotonicElapsed = later.monotonic - earlier.monotonic;
  return (
    wallElapsed >= 0 &&
    monotonicElapsed >= 0 &&
    Math.abs(wallElapsed - monotonicElapsed) <= clockAllowance(monotonicElapsed)
  );
};

/** Evaluates UTC from a server stamp and local elapsed time. */
export class WeeklyClock {
  private _measurements = new WeakMap<object, ClockReading>();
  private _lastReading?: ClockReading;
  private _sample?: ServerSample;

  constructor(private readonly _source: ClockSource) {}

  startMeasurement(): object {
    const reading = this._readNow();
    const measurement = {};
    if (reading) {
      this._measurements.set(measurement, reading);
    }
    return measurement;
  }

  observe(serverTime: number | undefined, started: object): void {
    if (!this._measurements.has(started)) {
      return;
    }

    const received = this._readNow();
    const sent = this._measurements.get(started);
    if (!received || !sent) {
      return;
    }
    this._measurements.delete(started);

    const rtt = received.monotonic - sent.monotonic;
    if (
      serverTime === undefined ||
      !Number.isInteger(serverTime) ||
      Math.abs(serverTime) > MAX_DATE_MS ||
      rtt > MAX_RTT_MS ||
      !clocksAgree(sent, received)
    ) {
      this.invalidate();
      return;
    }
    this._sample = { serverUtc: serverTime, received, rtt };
  }

  invalidate(): void {
    this._measurements = new WeakMap();
    this._lastReading = undefined;
    this._sample = undefined;
  }

  nowInterval(): UtcInterval | undefined {
    const now = this._readNow();
    const sample = this._sample;
    if (!now || !sample) {
      return undefined;
    }

    const age = now.monotonic - sample.received.monotonic;
    const elapsedSinceSend = age + sample.rtt;
    const uncertainty = clockAllowance(elapsedSinceSend);
    // The server may have stamped the response anywhere within the round trip.
    return {
      lowerUtc: sample.serverUtc + Math.floor(age - uncertainty),
      upperUtc: sample.serverUtc + Math.ceil(elapsedSinceSend + uncertainty),
    };
  }

  private _readNow(): ClockReading | undefined {
    const wall = this._source.wallNow();
    const monotonic = this._source.monotonicNow();
    if (!Number.isFinite(wall) || !Number.isFinite(monotonic) || monotonic < 0) {
      this.invalidate();
      return undefined;
    }

    const reading = { wall, monotonic };
    if (
      (this._lastReading && !clocksAgree(this._lastReading, reading)) ||
      (this._sample && !clocksAgree(this._sample.received, reading))
    ) {
      this.invalidate();
    }
    if (this._sample && monotonic - this._sample.received.monotonic > MAX_SAMPLE_AGE_MS) {
      this._sample = undefined;
    }
    this._lastReading = reading;
    return reading;
  }
}
