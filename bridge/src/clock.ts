/** Time source seam: production uses the wall clock, tests a FakeClock. */
export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export class FakeClock implements Clock {
  #t: number;
  constructor(start = Date.parse("2026-10-23T18:00:00Z")) {
    this.#t = start;
  }
  now(): number {
    return this.#t;
  }
  advance(ms: number): number {
    this.#t += ms;
    return this.#t;
  }
  set(ms: number) {
    this.#t = ms;
  }
}

export const iso = (ms: number) => new Date(ms).toISOString();
