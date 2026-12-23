const real = { setTimeout: globalThis.setTimeout, now: Date.now };

/**
 * Takes the waiting out of requests, between `begin` and `end`. All test files share one API client,
 * and with it one rate limiter, so what one file has sent could hold up the next. The limiter drops
 * every request whose age is not below its window, and an age worked out from NaN never is: nothing
 * sent earlier counts, and nothing is left behind that counts later. Delays before a retry are skipped.
 */
export const noWaiting = {
  begin(): void {
    Date.now = () => NaN;
    globalThis.setTimeout = ((fn: () => void) => real.setTimeout(fn, 0)) as typeof setTimeout;
  },
  /** A timer that keeps its real length. */
  timer: (fn: () => void, ms: number) => real.setTimeout(fn, ms),
  end(): void {
    globalThis.setTimeout = real.setTimeout;
    Date.now = real.now;
  },
};
