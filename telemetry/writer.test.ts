import { describe, expect, test } from "bun:test";
import { Writer, type SqlClient } from "./writer";
import { parseSettings } from "./settings";
import { startRecorder, setRecorderForTests, recorder, type LiveRecorder } from "./recorder";
import { v7 as uuidv7 } from "uuid";

/** A SQL layer that records statements and fails on demand. */
class FakeSql implements SqlClient {
  queries: Array<{ text: string; params: unknown[] }> = [];
  failNext = 0;
  failAlways = false;
  ended = 0;
  rows: unknown[] = [];
  async unsafe(text: string, params: unknown[] = []): Promise<unknown> {
    if (this.failAlways || this.failNext > 0) {
      this.failNext = Math.max(0, this.failNext - 1);
      throw new Error("connection refused");
    }
    this.queries.push({ text, params });
    return this.rows;
  }
  async end(): Promise<void> {
    this.ended++;
  }
  inserts(table: string) {
    return this.queries.filter((q) => q.text.startsWith(`insert into ${table} `));
  }
}

function writer(sql: FakeSql, budgetBytes = 64 * 1024 * 1024) {
  return new Writer({ connect: () => sql, budgetBytes, flushMs: 60_000 });
}

const event = (kind = "rpc", data = "{}") => [uuidv7(), new Date(), "s1", kind, data];

function gapEvents(sql: FakeSql) {
  return sql
    .inserts("events")
    .flatMap((q) => {
      const out: any[] = [];
      for (let i = 0; i < q.params.length; i += 5) if (q.params[i + 3] === "gap") out.push(JSON.parse(q.params[i + 4] as string));
      return out;
    });
}

describe("writer", () => {
  test("one multi-row insert per table per flush, on conflict do nothing", async () => {
    const sql = new FakeSql();
    const w = writer(sql);
    for (let i = 0; i < 3; i++) w.push("events", event());
    w.push("tool_calls", [uuidv7(), new Date(), "s1", "listLocalFalconScanReports", "{}", null, 10, "ok", null, 5, null, null]);
    await w.flushOnce();
    expect(sql.inserts("events")).toHaveLength(1);
    expect(sql.inserts("events")[0].params).toHaveLength(15);
    expect(sql.inserts("events")[0].text).toContain("on conflict do nothing");
    expect(sql.inserts("tool_calls")).toHaveLength(1);
    expect(w.queuedRows()).toBe(0);
  });

  test("over budget: bodies are dropped first, then the oldest rows, and a gap event says so", async () => {
    const sql = new FakeSql();
    const w = writer(sql, 4_000);
    const big = Buffer.alloc(900, 1); // under the per-body cap (a quarter of the budget)
    w.pushBody("2026-12-02", Buffer.alloc(32, 1), big, "application/json");
    w.pushBody("2026-12-02", Buffer.alloc(32, 2), big, "application/json");
    const first = event("rpc", JSON.stringify({ n: "first" }));
    w.push("events", first);
    // Each row is ~250 bytes; push until the budget forces drops.
    for (let i = 0; i < 20; i++) w.push("events", event("rpc", JSON.stringify({ n: i, pad: "x".repeat(150) })));
    const s = w.stats();
    expect(s.droppedBodies).toBe(2);
    expect(s.droppedRows).toBeGreaterThan(0);
    expect(w.queueBytes()).toBeLessThanOrEqual(4_000);
    await w.flushOnce();
    // The oldest row went before newer ones.
    const sent = sql.inserts("events").flatMap((q) => q.params);
    expect(sent).not.toContain(first[0]);
    expect(sql.inserts("bodies")).toHaveLength(0);
    const [gap] = gapEvents(sql);
    expect(gap.bodies).toBe(2);
    expect(gap.rows.events).toBe(s.droppedRows);
    expect(gap.reasons.budget).toBe(2 + s.droppedRows);
  });

  test("push never blocks or throws, even with the database down", async () => {
    const sql = new FakeSql();
    sql.failAlways = true;
    const w = writer(sql, 10_000);
    for (let i = 0; i < 1_000; i++) w.push("events", event());
    expect(w.queueBytes()).toBeLessThanOrEqual(10_000);
    await w.flushOnce();
    await w.flushOnce();
    expect(w.stats().failedInserts).toBeGreaterThan(0);
  });

  test("a failed insert is retried once, then dropped and recorded as a gap", async () => {
    const sql = new FakeSql();
    const w = writer(sql);
    w.push("events", event("rpc"));
    sql.failNext = 1;
    await w.flushOnce(); // fails, kept for one more try
    expect(w.queuedRows()).toBe(1);
    expect(w.stats().droppedRows).toBe(0);
    await w.flushOnce(); // retry succeeds
    expect(w.queuedRows()).toBe(0);
    expect(sql.inserts("events")).toHaveLength(1);

    w.push("events", event("rpc"));
    sql.failNext = 2;
    await w.flushOnce(); // fails
    await w.flushOnce(); // fails again: dropped
    expect(w.queuedRows()).toBe(0);
    expect(w.stats().droppedRows).toBe(1);
    await w.flushOnce(); // the gap event is written
    const [gap] = gapEvents(sql);
    expect(gap.rows.events).toBe(1);
    expect(gap.reasons.insert_failed).toBe(1);
    expect(gap.error).toContain("connection refused");
  });

  test("a retried batch goes ahead of rows queued after it", async () => {
    const sql = new FakeSql();
    const w = writer(sql);
    const older = event("rpc");
    w.push("events", older);
    sql.failNext = 1;
    await w.flushOnce();
    const newer = event("rpc");
    w.push("events", newer);
    await w.flushOnce();
    const params = sql.inserts("events")[0].params;
    expect(params.indexOf(older[0])).toBeLessThan(params.indexOf(newer[0]));
  });

  test("bodies: one copy per (day, sha); remembered only after the insert succeeds", async () => {
    const sql = new FakeSql();
    const w = writer(sql);
    const sha = Buffer.alloc(32, 7);
    w.pushBody("2026-12-02", sha, Buffer.from("{}"), "application/json");
    w.pushBody("2026-12-02", sha, Buffer.from("{}"), "application/json"); // same body again: queued once
    expect(w.stats().queuedBodies).toBe(1);
    sql.failNext = 1;
    await w.flushOnce();
    expect(w.hasBody("2026-12-02", sha)).toBe(true); // still pending for its retry
    await w.flushOnce();
    expect(sql.inserts("bodies")).toHaveLength(1);
    w.pushBody("2026-12-02", sha, Buffer.from("{}"), "application/json"); // written today: skipped
    expect(w.stats().queuedBodies).toBe(0);
    w.pushBody("2026-12-03", sha, Buffer.from("{}"), "application/json"); // a new day stores it again
    expect(w.stats().queuedBodies).toBe(1);
  });

  test("a body that fails twice is forgotten, so a later copy is sent again", async () => {
    const sql = new FakeSql();
    const w = writer(sql);
    const sha = Buffer.alloc(32, 9);
    w.pushBody("2026-12-02", sha, Buffer.from("x"), "text/plain");
    sql.failNext = 2;
    await w.flushOnce();
    await w.flushOnce();
    expect(w.hasBody("2026-12-02", sha)).toBe(false);
  });

  test("session writes for one id coalesce into one upsert; recovery clears the end", async () => {
    const sql = new FakeSql();
    const w = writer(sql);
    w.pushSession({ id: "s1", transport: "http", startedAt: new Date("2026-12-02T10:00:00Z"), platform: "Other" });
    w.pushSession({ id: "s1", end: { at: new Date(), reason: "evicted" } });
    w.pushSession({ id: "s1", recoveries: 1, end: "clear" });
    w.pushSession({ id: "s1", clientName: "claude-code", platform: "Claude Code" });
    await w.flushOnce();
    const upserts = sql.inserts("sessions");
    expect(upserts).toHaveLength(1);
    const p = upserts[0].params;
    expect(p[0]).toBe("s1");
    expect(p[2]).toBe("Claude Code");
    expect(p[15]).toBeNull(); // ended_at not set: the latest state is "recovered"
    const update = sql.queries.find((q) => q.text.startsWith("update sessions"))!;
    expect(update.params).toEqual(["s1", 1, true]);
  });

  test("an end after a recovery keeps the end and still counts the recovery", async () => {
    const sql = new FakeSql();
    const w = writer(sql);
    w.pushSession({ id: "s2", recoveries: 1, end: "clear" });
    w.pushSession({ id: "s2", end: { at: new Date(), reason: "idle" } });
    await w.flushOnce();
    const p = sql.inserts("sessions")[0].params;
    expect(p[16]).toBe("idle");
    expect(sql.queries.find((q) => q.text.startsWith("update sessions"))!.params).toEqual(["s2", 1, false]);
  });

  test("api keys and tools coalesce by key", async () => {
    const sql = new FakeSql();
    const w = writer(sql);
    for (let i = 0; i < 5; i++) w.pushApiKey("fp1");
    w.pushApiKey("fp2");
    w.pushTool({ name: "runLocalFalconScan", spendsCredits: true, version: "1" });
    w.pushTool({ name: "runLocalFalconScan", spendsCredits: true, version: "1" });
    await w.flushOnce();
    expect(sql.inserts("api_keys")[0].params).toHaveLength(6);
    expect(sql.inserts("tools")[0].params).toHaveLength(6);
  });

  test("large batches split under the parameter limit", async () => {
    const sql = new FakeSql();
    const w = writer(sql);
    for (let i = 0; i < 13_000; i++) w.push("events", event());
    await w.flushOnce();
    const inserts = sql.inserts("events");
    expect(inserts.length).toBe(2);
    for (const q of inserts) expect(q.params.length).toBeLessThanOrEqual(60_000);
  });

  test("a hung query times out, counts as failed and resets the connection", async () => {
    let connects = 0;
    const hung: SqlClient = { unsafe: () => new Promise(() => {}), end: async () => {} };
    const w = new Writer({ connect: () => (connects++, hung), budgetBytes: 1e6, flushMs: 60_000, queryTimeoutMs: 50 });
    w.push("events", event());
    await w.flushOnce();
    expect(w.stats().failedInserts).toBe(1);
    expect(w.queuedRows()).toBe(1);
    await w.flushOnce();
    expect(connects).toBe(2);
  });

  test("flush(timeout) returns within the timeout even if the database hangs", async () => {
    const hung: SqlClient = { unsafe: () => new Promise(() => {}), end: async () => {} };
    const w = new Writer({ connect: () => hung, budgetBytes: 1e6, flushMs: 60_000 });
    w.push("events", event());
    const t0 = Date.now();
    await w.flush(100);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
});

describe("kill switch", () => {
  test("settings rows parse to recording and sample rate; bad values keep the current ones", () => {
    const cur = { recording: true, bodySampleRate: 1 };
    expect(parseSettings([{ key: "recording", value: false }], cur).recording).toBe(false);
    expect(parseSettings([{ key: "recording", value: "false" }], cur).recording).toBe(false);
    expect(parseSettings([{ key: "body_sample_rate", value: 0.1 }], cur).bodySampleRate).toBe(0.1);
    expect(parseSettings([{ key: "body_sample_rate", value: "abc" }], cur).bodySampleRate).toBe(1);
    expect(parseSettings([{ key: "body_sample_rate", value: 7 }], cur).bodySampleRate).toBe(1);
  });

  test("settings.recording = false stops queueing within one poll; true resumes it", async () => {
    const sql = new FakeSql();
    sql.rows = [{ key: "recording", value: false }];
    const live = (await startRecorder(
      {
        databaseUrl: "postgres://unused", fingerprintSalt: "test-salt-0123456789", serverVersion: "t", instance: "i",
        budgetBytes: 1e6, largeBodyBytes: 4e6, flushMs: 60_000, bodySampleRate: 1, settingsPollMs: 60_000, healthMs: 60_000,
      },
      { connect: () => sql },
    )) as LiveRecorder;
    try {
      await new Promise((r) => setTimeout(r, 20)); // first poll
      expect(recorder.active).toBe(false);
      recorder.event("rpc", "s1", {});
      recorder.sessionStarted({ id: "s1", transport: "http" });
      expect(live.stats().queuedRows).toBe(0);
      expect(live.stats().recording).toBe(false);

      live.setSettings({ recording: true });
      recorder.event("rpc", "s1", {});
      expect(live.stats().queuedRows).toBe(1);
    } finally {
      await live.stop();
      setRecorderForTests(undefined);
    }
  });

  test("body_sample_rate 0 keeps rows but no bodies", async () => {
    const sql = new FakeSql();
    sql.rows = [{ key: "body_sample_rate", value: 0 }];
    const live = (await startRecorder(
      {
        databaseUrl: "postgres://unused", fingerprintSalt: "test-salt-0123456789", serverVersion: "t", instance: "i",
        budgetBytes: 1e6, largeBodyBytes: 4e6, flushMs: 60_000, bodySampleRate: 1, settingsPollMs: 60_000, healthMs: 60_000,
      },
      { connect: () => sql },
    )) as LiveRecorder;
    try {
      await new Promise((r) => setTimeout(r, 20));
      recorder.toolCall({
        id: uuidv7(), startedAt: new Date(), sessionId: "s1", tool: "t", args: {}, outcome: "ok", durationMs: 1,
        response: { content: [{ type: "text", text: "hello" }] },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(live.stats().queuedRows).toBe(1);
      expect(live.stats().queuedBodies).toBe(0);
    } finally {
      await live.stop();
      setRecorderForTests(undefined);
    }
  });
});
