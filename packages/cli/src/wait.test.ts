import { describe, expect, test } from "bun:test";
import { CliError } from "./errors.js";
import { testIo } from "./testIo.js";
import { parseDuration, pollUntil, progressLine, unlessInterrupted, withInterrupt } from "./wait.js";

describe("parseDuration", () => {
  test.each([["90s", 90_000], ["15m", 900_000], ["2h", 7_200_000], ["24h", 86_400_000]])("%s", (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });

  test.each(["", "0s", "0m", "15", "m", "1.5h", "-5m", "15 m", "15M", "1d", "25h", "86401s", "99999999999999999999s"])(
    "%p is bad usage",
    (text) => {
      expect(() => parseDuration(text)).toThrow(expect.objectContaining({ exit: 2 }));
    },
  );
});

describe("pollUntil", () => {
  /** Polls with a fake clock, and gives the time of each check. */
  async function poll(check: (n: number) => unknown, timeoutMs = 60_000) {
    const { io } = testIo();
    const times: number[] = [];
    const result = await pollUntil(io, {
      check: async () => { times.push(io.now()); return check(times.length); },
      timeoutMs,
      intervalMs: 5_000,
      maxIntervalMs: 20_000,
    }).catch((error) => error);
    return { result, times };
  }

  test("returns the first result", async () => {
    const { result, times } = await poll((n) => (n === 3 ? "done" : undefined));
    expect(result).toBe("done");
    expect(times).toHaveLength(3);
  });

  test("starts at the interval, rises to the longest one, and checks once at the limit", async () => {
    const { result, times } = await poll(() => undefined, 100_000);
    expect(result).toBeUndefined();
    const gaps = times.slice(1).map((time, i) => time - times[i]);
    expect(gaps[0]).toBe(5_000);
    expect(Math.max(...gaps)).toBe(20_000);
    expect(times.at(-1)).toBe(100_000);
  });

  test("a limit shorter than the interval still gets its last check", async () => {
    expect((await poll(() => undefined, 1_000)).times).toEqual([0, 1_000]);
    expect((await poll((n) => (n === 2 ? "done" : undefined), 1_000)).result).toBe("done");
  });

  test("a failed check does not end the wait", async () => {
    const { result } = await poll((n) => {
      if (n === 1) throw new CliError("Local Falcon had a problem.", 1);
      if (n === 2) throw new Error("other");
      return "done";
    });
    expect(result).toBe("done");
  });

  test.each([3, 2])("a failure with exit %d ends it at once", async (exit) => {
    const { result, times } = await poll(() => { throw new CliError("no", exit); });
    expect(result).toMatchObject({ exit });
    expect(times).toHaveLength(1);
  });
});

test("a check that never answers is given up 5 seconds after the limit", async () => {
  const due: number[] = [];
  const { io } = testIo({ after: (ms, fn) => { due.push(ms); if (due.length === 2) setTimeout(fn, 0); return () => {}; } });
  let checks = 0;
  const check = () => (checks++ ? new Promise<string>(() => {}) : Promise.resolve(undefined));
  expect(await pollUntil(io, { check, timeoutMs: 60_000, intervalMs: 5_000, maxIntervalMs: 20_000 })).toBeUndefined();
  expect(due).toEqual([65_000, 60_000]);
});

test("a second look comes soon, however long the first one took", async () => {
  const { io } = testIo();
  const times: number[] = [];
  const check = async () => { times.push(io.now()); return times.length === 7 ? "done" : undefined; };
  expect(await pollUntil(io, { check, timeoutMs: 600_000, intervalMs: 5_000, maxIntervalMs: 20_000, soon: () => times.length === 6 })).toBe("done");
  const gaps = times.slice(1).map((at, i) => at - times[i]);
  expect(gaps.slice(-2)).toEqual([20_000, 5_000]);
});

describe("withInterrupt", () => {
  test("remembers Ctrl-C between two steps, and starts nothing after it", async () => {
    const before = process.listenerCount("SIGINT");
    await withInterrupt(async (interrupt) => {
      expect(process.listenerCount("SIGINT")).toBe(before + 1);
      expect(await interrupt.race(async () => "done", () => "stopped")).toBe("done");
      expect(interrupt.pressed).toBe(false);
      process.emit("SIGINT");
      expect(interrupt.pressed).toBe(true);
      let started = false;
      expect(await interrupt.race(async () => { started = true; return "done"; }, () => "stopped")).toBe("stopped");
      expect(started).toBe(false);
    });
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  test("a step that is over does not react", async () => {
    let reacted = false;
    await withInterrupt(async (interrupt) => {
      await interrupt.race(async () => "done", () => { reacted = true; return "stopped"; });
      process.emit("SIGINT");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(reacted).toBe(false);
  });
});

test("Ctrl-C ends unlessInterrupted, which leaves no listener behind", async () => {
  const before = process.listenerCount("SIGINT");
  const pending = unlessInterrupted(() => new Promise<string>(() => {}), () => "stopped");
  process.emit("SIGINT");
  expect(await pending).toBe("stopped");
  expect(await unlessInterrupted(async () => "done", () => "stopped")).toBe("done");
  expect(process.listenerCount("SIGINT")).toBe(before);
});

describe("progressLine", () => {
  /** A terminal whose timers run only when the test says so. */
  function terminal(over: Parameters<typeof testIo>[0] = {}) {
    let clock = 0;
    let due: { at: number; fn: () => void }[] = [];
    const { io, written } = testIo({
      stderrTty: true,
      now: () => clock,
      after: (ms, fn) => {
        const timer = { at: clock + ms, fn };
        due.push(timer);
        return () => { due = due.filter((t) => t !== timer); };
      },
      ...over,
    });
    const pass = (ms: number) => {
      const end = clock + ms;
      for (;;) {
        const next = due.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        due = due.filter((t) => t !== next);
        clock = next.at;
        next.fn();
      }
      clock = end;
    };
    return { io, written, pass, timers: () => due.length };
  }

  test.each<[string, Parameters<typeof testIo>[0]]>([
    ["stderr is not a terminal", { stderrTty: false }],
    ["CI is set", { env: { CI: "1" } }],
  ])("writes nothing and starts no timer when %s", (_name, over) => {
    const { io, written, pass, timers } = terminal(over);
    const line = progressLine(io, "Scanning", "win32");
    pass(5_000);
    expect(timers()).toBe(0);
    line.stop();
    expect(line.live).toBe(false);
    expect(written).toEqual({ stdout: "", stderr: "" });
  });

  test("redraws one line on stderr four times a second, and clears it at the end", () => {
    const { io, written, pass, timers } = terminal();
    const line = progressLine(io, "Scanning", "win32");
    expect(written.stderr).toBe("\r| Scanning… 0:00");
    pass(85_000);
    expect(written.stderr).toEndWith(" Scanning… 1:25");
    expect(written.stderr.split("\r")).toHaveLength(1 + 1 + 340);
    expect(written.stderr).not.toContain("\n");
    line.stop();
    expect(written.stderr).toMatch(/\r {16}\r$/);
    expect(timers()).toBe(0);
    const shown = written.stderr;
    pass(5_000);
    expect(written.stderr).toBe(shown);
    expect(written.stdout).toBe("");
  });

  test.each<[string, NodeJS.Platform, Record<string, string>, string]>([
    ["the older Windows console", "win32", {}, "|"],
    ["Windows Terminal", "win32", { WT_SESSION: "1" }, "⠋"],
    ["Linux", "linux", {}, "⠋"],
    ["macOS", "darwin", {}, "⠋"],
  ])("draws a mark that %s can show", (_name, platform, env, mark) => {
    const { io, written } = terminal({ env });
    progressLine(io, "Scanning", platform);
    expect(written.stderr).toBe(`\r${mark} Scanning… 0:00`);
  });

  test("is cleared before anything else is written to stderr", () => {
    const { io, written } = terminal();
    const line = progressLine(io, "Scanning", "win32");
    line.io.err("A warning.\n");
    line.stop();
    expect(written.stderr).toBe(`\r| Scanning… 0:00\r${" ".repeat(16)}\rA warning.\n`);
  });

  test("shows hours, and stays within a narrow window", () => {
    const hours = terminal();
    progressLine(hours.io, "Scanning", "win32");
    hours.pass(3_725_000);
    expect(hours.written.stderr).toEndWith("Scanning… 1:02:05");
    const narrow = terminal({ columns: 10 });
    progressLine(narrow.io, "Waiting for report 1a2b3c4d5e6f7a8", "win32");
    expect(narrow.written.stderr).toBe("\r| Waiting");
    const unknown = terminal({ columns: 0 });
    progressLine(unknown.io, "Scanning", "win32");
    expect(unknown.written.stderr).toBe("\r| Scanning… 0:00");
  });
});
