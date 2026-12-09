import { afterEach, describe, expect, test } from "bun:test";
import os from "node:os";
import { isMemoryPressure, memoryLimitBytes, memoryPressureWarning } from "./memoryLimit";

const MB = 1024 * 1024;
const GB = 1024 * MB;
// A machine with 32 GB, so a 16 GB container limit is "smaller than the host".
const host = (constrained?: () => unknown) => ({ constrainedMemory: constrained, totalmem: () => 32 * GB });

describe("memoryLimitBytes", () => {
  test("MEMORY_LIMIT_MB wins when it is a positive number", () => {
    expect(memoryLimitBytes({ MEMORY_LIMIT_MB: "16384" })).toBe(16384 * 1024 * 1024);
    expect(memoryLimitBytes({ MEMORY_LIMIT_MB: "16384" }, host(() => 2 * GB))).toBe(16384 * MB);
    expect(memoryLimitBytes({ MEMORY_LIMIT_MB: " 512 " }, host())).toBe(512 * MB);
  });

  for (const value of ["0", "-512", "abc", "", "16384mb", "Infinity", "NaN"]) {
    test(`MEMORY_LIMIT_MB=${JSON.stringify(value)} is ignored`, () => {
      // Ignored means the next source decides, exactly as if it were not set.
      expect(memoryLimitBytes({ MEMORY_LIMIT_MB: value }, host(() => 16 * GB))).toBe(16 * GB);
      expect(memoryLimitBytes({ MEMORY_LIMIT_MB: value }, host())).toBeUndefined();
      expect(memoryLimitBytes({ MEMORY_LIMIT_MB: value })).toBe(memoryLimitBytes({}));
    });
  }

  test("the runtime's container limit is used when it is below the machine's memory", () => {
    expect(memoryLimitBytes({}, host(() => 16 * GB))).toBe(16 * GB);
  });

  test("no limit is reported when the runtime only echoes the machine's memory, or nothing", () => {
    // Bun with no container limit returns the machine's total; Node returns 0.
    expect(memoryLimitBytes({}, host(() => 32 * GB))).toBeUndefined();
    expect(memoryLimitBytes({}, host(() => 64 * GB))).toBeUndefined();
    expect(memoryLimitBytes({}, host(() => 0))).toBeUndefined();
    expect(memoryLimitBytes({}, host(() => undefined))).toBeUndefined();
    expect(memoryLimitBytes({}, host(() => Number.NaN))).toBeUndefined();
    expect(memoryLimitBytes({}, host(() => { throw new Error("not supported"); }))).toBeUndefined();
    // A runtime without process.constrainedMemory at all.
    expect(memoryLimitBytes({}, host())).toBeUndefined();
  });

  test("never falls back to the machine's memory", () => {
    const limit = memoryLimitBytes({});
    if (limit !== undefined) expect(limit).toBeLessThan(os.totalmem());
  });
});

describe("isMemoryPressure", () => {
  test("13.6 GB of 16 GB is pressure; 3.5 GB of 16 GB is not", () => {
    expect(isMemoryPressure(13.6 * GB, 16 * GB)).toBe(true);
    expect(isMemoryPressure(3.5 * GB, 16 * GB)).toBe(false);
  });

  test("the threshold itself counts, and the ratio can be changed", () => {
    expect(isMemoryPressure(8 * GB, 10 * GB)).toBe(true);
    expect(isMemoryPressure(7.9 * GB, 10 * GB)).toBe(false);
    expect(isMemoryPressure(5 * GB, 10 * GB, 0.5)).toBe(true);
  });

  test("an unusable limit is never pressure", () => {
    expect(isMemoryPressure(1 * GB, 0)).toBe(false);
    expect(isMemoryPressure(1 * GB, -1)).toBe(false);
    expect(isMemoryPressure(1 * GB, Number.NaN)).toBe(false);
    expect(isMemoryPressure(Number.NaN, 16 * GB)).toBe(false);
  });
});

describe("/healthz reports the memory limit", () => {
  const saved = process.env.MEMORY_LIMIT_MB;
  afterEach(() => {
    if (saved === undefined) delete process.env.MEMORY_LIMIT_MB;
    else process.env.MEMORY_LIMIT_MB = saved;
  });

  async function health() {
    const { SessionManager, createUnifiedServer } = await import("./index");
    const manager = new SessionManager();
    const listener = createUnifiedServer(manager, ["http"]).listen(0, "127.0.0.1");
    await new Promise<void>(resolve => listener.once("listening", resolve));
    try {
      return await (await fetch(`http://127.0.0.1:${(listener.address() as any).port}/healthz`)).json() as any;
    } finally {
      await manager.cleanup();
      listener.closeAllConnections();
      await new Promise<void>(resolve => listener.close(() => resolve()));
    }
  }

  test("a known limit: limitMb and rssPctOfLimit are numbers, every existing field stays", async () => {
    process.env.MEMORY_LIMIT_MB = "16384";
    const body = await health();
    expect(body.status).toBe("ok");
    for (const key of ["uptime", "timestamp", "connectedSessions", "transports", "maxSessions", "sessionInactivityTimeoutMs", "memory", "bufferedEvents", "recorder"]) {
      expect(body).toHaveProperty(key);
    }
    for (const key of ["rssMb", "heapUsedMb", "heapTotalMb", "heapLimitMb", "externalMb", "heapUsedPctOfLimit"]) {
      expect(typeof body.memory[key]).toBe("number");
    }
    expect(body.memory.limitMb).toBe(16384);
    expect(body.memory.rssPctOfLimit).toBeGreaterThan(0);
    expect(body.memory.rssPctOfLimit).toBeLessThan(100);
    expect(body.memory.rssPctOfLimit).toBeCloseTo((body.memory.rssMb / 16384) * 100, 0);
  });

  test("an unknown limit: both are null", async () => {
    delete process.env.MEMORY_LIMIT_MB;
    // On a machine whose runtime reports a container limit this case cannot be seen.
    if (memoryLimitBytes({}) !== undefined) return;
    const body = await health();
    expect(body.memory.limitMb).toBeNull();
    expect(body.memory.rssPctOfLimit).toBeNull();
    expect(typeof body.memory.rssMb).toBe("number");
  });
});

describe("memoryPressureWarning (the periodic log line)", () => {
  const base = { heapUsedBytes: 1 * GB, heapLimitBytes: 4 * GB, sessions: 1200 };

  test("known limit: warns on resident memory against it", () => {
    const text = memoryPressureWarning({ ...base, rssBytes: 13.6 * GB, limitBytes: 16 * GB });
    expect(text).toBe("[Memory] Resident memory at 85.0% of the memory limit (13926MB used / 16384MB limit, heap 1024MB) across 1200 sessions. Consider lowering MAX_SESSIONS.");
  });

  test("known limit: quiet below the threshold, even when the heap figure looks full", () => {
    expect(memoryPressureWarning({ ...base, rssBytes: 3.5 * GB, limitBytes: 16 * GB })).toBeUndefined();
    // Under Bun the heap limit is not the container's, so it must not decide here.
    expect(memoryPressureWarning({ rssBytes: 3.5 * GB, limitBytes: 16 * GB, heapUsedBytes: 3.9 * GB, heapLimitBytes: 4 * GB, sessions: 5 })).toBeUndefined();
  });

  test("unknown limit: the heap-based warning, worded as before", () => {
    expect(memoryPressureWarning({ rssBytes: 4 * GB, limitBytes: undefined, heapUsedBytes: 3.4 * GB, heapLimitBytes: 4 * GB, sessions: 2000 }))
      .toBe("[Memory] Heap at 85.0% of limit (3482MB used / 4096MB limit, rss 4096MB) across 2000 sessions. Sessions cost ~1.3MB each; consider lowering MAX_SESSIONS or raising --max-old-space-size.");
    expect(memoryPressureWarning({ rssBytes: 30 * GB, limitBytes: undefined, heapUsedBytes: 1 * GB, heapLimitBytes: 4 * GB, sessions: 2000 })).toBeUndefined();
  });
});
