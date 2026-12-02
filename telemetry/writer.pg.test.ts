import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { v7 as uuidv7 } from "uuid";

// Runs against a real Postgres loaded with mcp-analytics db/001_schema.sql.
// Skipped unless MCPA_TEST_DATABASE_URL is set, e.g.
//   MCPA_TEST_DATABASE_URL=postgres://localhost:5432/mcpa_test bun test telemetry/writer.pg.test.ts
// The test truncates the recorder tables in that database.
const url = process.env.MCPA_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe("writer against Postgres", () => {
  let db: any;
  let startRecorder: typeof import("./recorder").startRecorder;
  let setRecorderForTests: typeof import("./recorder").setRecorderForTests;
  let rec: typeof import("./recorder");

  const config = (over: Record<string, unknown> = {}) => ({
    databaseUrl: url!, fingerprintSalt: "pg-test-salt-0123456789", serverVersion: "9.9.9", instance: "pg-test",
    budgetBytes: 64 * 1024 * 1024, largeBodyBytes: 1024, flushMs: 60_000, bodySampleRate: 1,
    settingsPollMs: 60_000, healthMs: 60_000, ...over,
  });

  beforeAll(async () => {
    const { default: postgres } = await import("postgres");
    db = postgres(url!, { max: 1, onnotice: false });
    rec = await import("./recorder");
    startRecorder = rec.startRecorder;
    setRecorderForTests = rec.setRecorderForTests;
    await db.unsafe("truncate sessions, api_keys, tool_calls, api_calls, events, bodies, health, tools");
    await db.unsafe("update settings set value = 'true' where key = 'recording'");
    await db.unsafe("update settings set value = '1.0' where key = 'body_sample_rate'");
  });

  afterAll(async () => {
    setRecorderForTests(undefined);
    await db?.end();
  });

  test("every recorder table round-trips", async () => {
    const live = await startRecorder(config());
    try {
      const r = rec.recorder;
      r.sessionStarted({ id: "pg-s1", transport: "http", keyFp: "fp-abc", requestSource: "claude", profile: "normal", ip: "::ffff:10.0.0.7", userAgent: "ua\u0000x", keyInUrl: true });
      r.sessionInitialized("pg-s1", { name: "claude-code", version: "2.1.0" }, "normal", "sha123", "claude");
      const toolCallId = uuidv7();
      r.toolCall({
        id: toolCallId, startedAt: new Date(), sessionId: "pg-s1", tool: "runLocalFalconScan",
        args: { keyword: "dentist\u0000" }, outcome: "ok", durationMs: 1234.5, scanKey: "abc123",
        response: { content: [{ type: "text", text: "x".repeat(5_000) }] }, // over largeBodyBytes: hashed off the loop
      });
      r.apiCall({
        id: uuidv7(), at: new Date(), toolCallId, sessionId: "pg-s1", method: "POST", path: "/v2/run-scan/", status: 202,
        durationMs: 20_000, queueWaitMs: 3, attempt: 1, requestBody: '{"query":{}}', responseBody: '{"ok":true}', responseContentType: "application/json",
      });
      r.event("initialize", "pg-s1", { method: "initialize", params: { clientInfo: { name: "claude-code" } } });
      r.tool({ name: "runLocalFalconScan", title: "Run Ranking Scan", readOnly: false, spendsCredits: true });
      r.countStatus(200);
      r.countStatus(404);
      live.sampleHealth({ sessions: 12, sessionLimit: 2000 });
      await new Promise((res) => setTimeout(res, 50));
      await live.flush(5_000);
      expect(live.stats().failedInserts).toBe(0);

      const [s] = await db`select * from sessions where id = 'pg-s1'`;
      expect(s.platform).toBe("Claude Code");
      expect(s.client_name).toBe("claude-code");
      expect(s.key_fp).toBe("fp-abc");
      expect(s.key_in_url).toBe(true);
      expect(s.transport).toBe("http");
      expect(s.server_version).toBe("9.9.9");
      expect(s.ip).toBe("::ffff:10.0.0.7");
      expect(s.user_agent).toBe("uax");
      expect(s.tools_list_sha).toBe("sha123");

      const [tc] = await db`select * from tool_calls where id = ${toolCallId}`;
      expect(tc.args).toEqual({ keyword: "dentist" });
      expect(tc.duration_ms).toBe(1235);
      expect(tc.scan_key).toBe("abc123");
      const [body] = await db`select * from bodies where sha256 = ${tc.response_sha}`;
      expect(body.bytes).toBe(tc.response_bytes);
      expect(JSON.parse(Buffer.from(body.data).toString()).content[0].text).toHaveLength(5_000);

      const [ac] = await db`select * from api_calls where tool_call_id = ${toolCallId}`;
      expect(ac.status).toBe(202);
      expect(ac.queue_wait_ms).toBe(3);
      expect(ac.response_bytes).toBe(11);

      expect((await db`select * from api_keys where key_fp = 'fp-abc'`).length).toBe(1);
      const [t] = await db`select * from tools where name = 'runLocalFalconScan'`;
      expect(t.spends_credits).toBe(true);
      expect(t.category).toBe("Scans & campaign runs");
      const [h] = await db`select * from health where instance = 'pg-test'`;
      expect(h.sessions).toBe(12);
      expect(h.session_limit).toBe(2000);
      expect(h.http_status).toEqual({ "200": 1, "404": 1 });
      expect((await db`select * from events where session_id = 'pg-s1' and kind = 'initialize'`).length).toBe(1);
    } finally {
      await live.stop();
    }
  });

  test("evicted then recovered: the end is cleared and recoveries goes up; a later end sticks", async () => {
    const live = await startRecorder(config());
    try {
      const r = rec.recorder;
      r.sessionStarted({ id: "pg-s2", transport: "http" });
      r.sessionEnded("pg-s2", "evicted");
      await live.flush(5_000);
      let [s] = await db`select * from sessions where id = 'pg-s2'`;
      expect(s.end_reason).toBe("evicted");
      const started = s.started_at;

      r.sessionStarted({ id: "pg-s2", transport: "http" }); // add() runs again on recovery
      r.sessionRecovered("pg-s2");
      await live.flush(5_000);
      [s] = await db`select * from sessions where id = 'pg-s2'`;
      expect(s.ended_at).toBeNull();
      expect(s.end_reason).toBeNull();
      expect(s.recoveries).toBe(1);
      expect(s.started_at).toEqual(started);
      expect((await db`select * from events where session_id = 'pg-s2' and kind = 'recovered'`).length).toBe(1);

      r.sessionEnded("pg-s2", "idle");
      await live.flush(5_000);
      [s] = await db`select * from sessions where id = 'pg-s2'`;
      expect(s.end_reason).toBe("idle");
      expect(s.recoveries).toBe(1);
    } finally {
      await live.stop();
    }
  });

  test("a body is stored once per day, even across restarts", async () => {
    for (let i = 0; i < 2; i++) {
      const live = await startRecorder(config());
      rec.recorder.apiCall({ id: uuidv7(), at: new Date(), method: "GET", path: "/v1/x", status: 200, durationMs: 1, attempt: 1, responseBody: '{"same":true}' });
      rec.recorder.apiCall({ id: uuidv7(), at: new Date(), method: "GET", path: "/v1/x", status: 200, durationMs: 1, attempt: 1, responseBody: '{"same":true}' });
      await new Promise((res) => setTimeout(res, 30));
      await live.flush(5_000);
      expect(live.stats().failedInserts).toBe(0);
      await live.stop();
    }
    const rows = await db`select count(*)::int as n from bodies where data = ${Buffer.from('{"same":true}')}`;
    expect(rows[0].n).toBe(1);
    expect((await db`select count(*)::int as n from api_calls where path = '/v1/x'`)[0].n).toBe(4);
  });

  test("flushing the same rows twice never double-counts", async () => {
    const live = await startRecorder(config());
    try {
      const id = uuidv7();
      const at = new Date();
      (live as any).writer.push("events", [id, at, "pg-dup", "rpc", "{}"]);
      await live.flush(5_000);
      (live as any).writer.push("events", [id, at, "pg-dup", "rpc", "{}"]);
      await live.flush(5_000);
      expect((await db`select count(*)::int as n from events where session_id = 'pg-dup'`)[0].n).toBe(1);
    } finally {
      await live.stop();
    }
  });

  test("kill switch: settings.recording = false stops recording within one poll, no restart", async () => {
    const live = await startRecorder(config({ settingsPollMs: 50 }));
    try {
      await new Promise((res) => setTimeout(res, 100));
      expect(rec.recorder.active).toBe(true);
      await db.unsafe("update settings set value = 'false' where key = 'recording'");
      await new Promise((res) => setTimeout(res, 200));
      expect(rec.recorder.active).toBe(false);
      rec.recorder.event("rpc", "pg-off", {});
      await live.flush(5_000);
      expect((await db`select count(*)::int as n from events where session_id = 'pg-off'`)[0].n).toBe(0);
      await db.unsafe("update settings set value = 'true' where key = 'recording'");
      await new Promise((res) => setTimeout(res, 200));
      expect(rec.recorder.active).toBe(true);
    } finally {
      await db.unsafe("update settings set value = 'true' where key = 'recording'");
      await live.stop();
    }
  });

  test("database unreachable: the recorder drops with a gap and never throws", async () => {
    const live = await startRecorder(config({ databaseUrl: "postgres://nobody@127.0.0.1:1/none" }));
    try {
      for (let i = 0; i < 100; i++) rec.recorder.event("rpc", "pg-down", { i });
      await live.flush(3_000);
      await live.flush(3_000);
      expect(live.stats().failedInserts).toBeGreaterThan(0);
      expect(live.stats().droppedRows).toBe(100);
    } finally {
      await live.stop();
    }
  });
});
