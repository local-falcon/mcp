import { fetchLocalFalconReport } from "../../../localfalcon.js";
import { callApi } from "./api.js";
import { dataOf } from "./cmd/shared.js";
import type { Ctx, Io, Option } from "./commands.js";
import { CliError, EXIT } from "./errors.js";
import { REPORT_SUMMARY_FIELDMASK } from "./fields.js";
import { emit } from "./output.js";
import { neededCommand } from "./shell.js";

const UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000 };
const LONGEST_MS = 24 * UNITS.h;
const STALLED_MS = 5_000;
const MISSING_MS = 60_000;

export const timeoutOption: Option = { type: "string", help: "How long to wait, such as 90s, 15m or 2h", default: "15m" };

/** Milliseconds in a time such as "90s", "15m" or "2h". */
export function parseDuration(s: string): number {
  const [, amount, unit] = /^(\d+)([smh])$/.exec(s) ?? [];
  const ms = Number(amount) * UNITS[unit];
  if (!(ms > 0 && ms <= LONGEST_MS)) {
    throw new CliError("--timeout must be a whole number above 0 with s, m or h, such as 90s, 15m or 2h, and at most 24h.", EXIT.usage);
  }
  return ms;
}

export type Interrupt = {
  /** Whether Ctrl-C has been pressed. */
  readonly pressed: boolean;
  /**
   * Runs some work, and stops waiting for it at Ctrl-C. The work itself is not stopped, so nothing
   * it does later may matter: what must not happen then belongs after this call. If Ctrl-C has
   * already been pressed, the work is not started.
   */
  race<T>(work: () => Promise<T>, interrupted: () => T | Promise<T>): Promise<T>;
};

/** Listens for Ctrl-C for as long as `run` takes, so that pressing it between two steps is not lost. */
export async function withInterrupt<T>(run: (interrupt: Interrupt) => Promise<T>): Promise<T> {
  let pressed = false;
  let release = () => {};
  const press = () => {
    pressed = true;
    release();
  };
  const signal = new Promise<void>((resolve) => { release = resolve; });
  process.on("SIGINT", press);
  try {
    return await run({
      get pressed() {
        return pressed;
      },
      async race<R>(work: () => Promise<R>, interrupted: () => R | Promise<R>): Promise<R> {
        if (pressed) return interrupted();
        let over = false;
        try {
          return await Promise.race([work(), signal.then(() => (over ? new Promise<never>(() => {}) : interrupted()))]);
        } finally {
          over = true;
        }
      },
    });
  } finally {
    process.off("SIGINT", press);
  }
}

/** One piece of work that Ctrl-C ends. */
export function unlessInterrupted<T>(work: () => Promise<T>, interrupted: () => T | Promise<T>): Promise<T> {
  return withInterrupt((interrupt) => interrupt.race(work, interrupted));
}

const REDRAW_MS = 250;

/** Minutes and seconds, with hours once there are any. */
function clock(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/**
 * One line on stderr that shows what is being waited for and for how long, kept up to date
 * until `stop`. Whatever else is written to stderr meanwhile must go through the `io` it gives,
 * which clears the line first. Unless stderr is a terminal outside CI, it is not `live` and
 * writes nothing. It runs on its own timer, so it does not change when anything is checked.
 */
export function progressLine(io: Io, what: string, platform: NodeJS.Platform = process.platform): { live: boolean; io: Io; stop(): void } {
  if (!io.stderrTty || io.env.CI?.trim()) return { live: false, io, stop: () => {} };
  // The older Windows console has no glyphs for the dots.
  const frames = platform !== "win32" || io.env.WT_SESSION || io.env.TERM_PROGRAM ? "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏" : "|/-\\";
  const started = io.now();
  let frame = 0;
  let shown = 0;
  let cancel = () => {};
  const clear = () => {
    if (shown) io.err(`\r${" ".repeat(shown)}\r`);
    shown = 0;
  };
  const draw = () => {
    // A line that wraps cannot be drawn over, so it is cut to the width.
    const text = `${frames[frame++ % frames.length]} ${what}… ${clock(io.now() - started)}`.slice(0, (io.columns || Infinity) - 1);
    io.err(`\r${text.padEnd(shown)}`);
    shown = text.length;
    cancel = io.after(REDRAW_MS, draw);
  };
  draw();
  return {
    live: true,
    io: { ...io, err: (s) => { clear(); io.err(s); } },
    stop: () => {
      cancel();
      clear();
    },
  };
}

/** Failures that checking again cannot mend: a refused key, or a request that is wrong. */
const isFinal = (error: unknown) => error instanceof CliError && (error.exit === EXIT.signIn || error.exit === EXIT.usage);

/**
 * Checks until there is a result, less and less often. It gives undefined at the time limit,
 * after one last check. Other than a final failure, a failed check only means checking again.
 * A check that is not answered is given up shortly after the limit.
 */
export async function pollUntil<T>(
  io: Io,
  o: { check(): Promise<T | undefined>; timeoutMs: number; intervalMs: number; maxIntervalMs: number; /** Whether to look again after the first interval, however long it has been. */ soon?(): boolean },
): Promise<T | undefined> {
  const end = io.now() + o.timeoutMs;
  let interval = o.intervalMs;
  for (;;) {
    const last = io.now() >= end;
    let stalled = false;
    let cancel = () => {};
    const limit = new Promise<undefined>((resolve) => {
      cancel = io.after(Math.max(0, end - io.now()) + STALLED_MS, () => {
        stalled = true;
        resolve(undefined);
      });
    });
    try {
      const result = await Promise.race([o.check(), limit]);
      if (result !== undefined) return result;
    } catch (error) {
      if (isFinal(error)) throw error;
    } finally {
      cancel();
    }
    if (last || stalled) return undefined;
    await io.sleep(Math.max(0, Math.min(o.soon?.() ? o.intervalMs : interval, end - io.now())));
    interval = Math.min(interval * 1.5, o.maxIntervalMs);
  }
}

/**
 * A report that was waited for: the report itself, or that it was not found, or why it could
 * not be read, or none of these while it is processing.
 */
export type Waited = { key: string; report?: object; missing?: boolean; problem?: string };

class NotFound extends CliError {
  constructor() {
    super("The report was not found.", EXIT.apiFailure);
  }
}

/** The asked-for fields of a scan report, or undefined while it is processing. */
async function readScanReport(io: Io, apiKey: string, report: string, fieldmask: string): Promise<object | undefined> {
  const reply = await callApi(io, () =>
    fetchLocalFalconReport(apiKey, report, fieldmask).catch((error) => {
      throw error?.status === 404 ? new NotFound() : error;
    }),
  );
  if (reply?._mcp_status === "processing") return undefined;
  if (!reply?.report_key) throw new CliError("Local Falcon sent a report that could not be read.", EXIT.apiFailure);
  return dataOf(io, reply);
}

/**
 * Waits until every scan report is finished, the time limit is reached, or the user presses Ctrl-C.
 * A final failure is returned with what was read before it. With `giveUpMissing`, a report is waited
 * for no longer than a minute of nothing but "not found", unless it has been seen processing. `label` names the wait on the
 * progress line, and `fieldmask` what is read of each report, its summary unless set.
 */
export async function waitForReports(
  io: Io,
  apiKey: string,
  reports: string[],
  o: { timeoutMs: number; interrupt: Interrupt; giveUpMissing?: boolean; label?: string; fieldmask?: string },
): Promise<{ waited: Waited[]; failure?: CliError }> {
  const waited: Waited[] = reports.map((key) => ({ key }));
  const processing = new Set<string>();
  const givenUp = new Set<string>();
  /** When a report was first not found, of the checks in a row that ended so. */
  const missingSince = new Map<string, number>();
  const what = reports.length === 1 ? `report ${reports[0]}` : `${reports.length} reports`;
  const progress = progressLine(io, o.label ?? `Waiting for ${what}`);

  const check = async () => {
    await Promise.all(
      waited.filter((w) => !w.report && !givenUp.has(w.key)).map(async (w) => {
        try {
          w.report = await readScanReport(progress.io, apiKey, w.key, o.fieldmask ?? REPORT_SUMMARY_FIELDMASK);
          w.problem = undefined;
          w.missing = false;
          missingSince.delete(w.key);
          if (!w.report) processing.add(w.key);
        } catch (error) {
          if (isFinal(error)) throw error;
          w.problem = error instanceof Error ? error.message : String(error);
          w.missing = error instanceof NotFound && !processing.has(w.key);
          if (!w.missing) {
            missingSince.delete(w.key);
            return;
          }
          const since = missingSince.get(w.key) ?? io.now();
          missingSince.set(w.key, since);
          if (o.giveUpMissing && io.now() - since >= MISSING_MS) givenUp.add(w.key);
        }
      }),
    );
    return waited.every((w) => w.report || givenUp.has(w.key)) || undefined;
  };

  if (!progress.live) io.err(`Waiting for ${what}.\n`);
  let interrupted = false;
  let failure: CliError | undefined;
  try {
    await o.interrupt.race<unknown>(
      () => pollUntil(io, { check, timeoutMs: o.timeoutMs, intervalMs: 5_000, maxIntervalMs: 20_000 }),
      () => { interrupted = true; },
    );
  } catch (error) {
    if (!isFinal(error)) throw error;
    failure = error as CliError;
  } finally {
    progress.stop();
  }
  return {
    failure,
    waited: waited.map(({ key, report, missing, problem }) => {
      if (report) return { key, report };
      if (missing) return { key, missing };
      // One failed check says nothing about a report that was processing before it.
      return processing.has(key) || interrupted ? { key } : { key, problem: problem ?? failure?.message };
    }),
  };
}

/** The failure for scans that have not finished. */
export function stillRunning(reports: string[]): CliError {
  const [subject, them] = reports.length === 1 ? ["The scan is", "the scan"] : ["Some scans are", "the scans"];
  return new CliError(
    `${subject} still running. Do not run ${them} again. Checking again costs nothing:\n` +
      neededCommand("reports wait", reports.length === 1 ? "the report key" : "the report keys", reports),
    EXIT.stillProcessing,
  );
}

/** Prints what is known and then fails. Not being able to print it must not hide the failure. */
export async function printAndFail(ctx: Ctx, data: unknown, failure: CliError): Promise<never> {
  try {
    await emit(ctx, data);
  } catch (error) {
    throw new CliError(`${(error as Error).message}\n${failure.message}`, failure.exit);
  }
  throw failure;
}
