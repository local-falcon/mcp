import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

// The HTTP server from index.ts, recording into a real Postgres. The Local
// Falcon API is mocked; nothing leaves the machine. Skipped unless
// MCPA_TEST_DATABASE_URL is set (see writer.pg.test.ts). Truncates recorder tables.
const url = process.env.MCPA_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

let apiStatus = 200;
mock.module("node-fetch", () => ({
  default: async (_url: unknown, _options: any) => {
    const body = apiStatus === 200 ? { success: true, data: { reports: [{ report_key: "r1" }], count: 1, credits: 5 } } : { success: false, message: "no" };
    return {
      ok: apiStatus === 200, status: apiStatus,
      headers: { get: () => "application/json" },
      json: async () => body, text: async () => JSON.stringify(body),
    };
  },
}));

maybe("HTTP sessions are recorded", () => {
  let db: any;
  let listener: any;
  let base = "";
  let manager: any;
  let live: any;
  let rec: typeof import("./recorder");
  const logs: string[] = [];
  const originalLog = console.log;

  beforeAll(async () => {
    const { default: postgres } = await import("postgres");
    db = postgres(url!, { max: 1, onnotice: false });
    await db.unsafe("truncate sessions, api_keys, tool_calls, api_calls, events, bodies, health, tools");
    await db.unsafe("update settings set value = 'true' where key = 'recording'");
    rec = await import("./recorder");
    live = await rec.startRecorder({
      databaseUrl: url!, fingerprintSalt: "http-test-salt-0123456789", serverVersion: "9.9.9", instance: "http-test",
      budgetBytes: 64 * 1024 * 1024, largeBodyBytes: 4 * 1024 * 1024, flushMs: 60_000, bodySampleRate: 1,
      settingsPollMs: 60_000, healthMs: 60_000,
    });
    const { SessionManager, createUnifiedServer } = await import("../index");
    manager = new SessionManager();
    listener = createUnifiedServer(manager, ["http"]).listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    base = `http://127.0.0.1:${listener.address().port}`;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
  });

  afterAll(async () => {
    console.log = originalLog;
    await manager?.cleanup();
    listener?.closeAllConnections();
    await new Promise<void>((resolve) => listener?.close(() => resolve()));
    await live?.stop();
    rec?.setRecorderForTests(undefined);
    await db?.end();
  });

  const KEY = "http-fixture-key-never-stored";
  const send = (body: any, sid?: string, extra: Record<string, string> = {}, path = "/mcp") =>
    fetch(base + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${KEY}`, "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-03-26", "user-agent": "claude-code/2.1.0", ...(sid ? { "mcp-session-id": sid } : {}), ...extra,
      },
      body: JSON.stringify(body),
    });
  const init = (path = "/mcp") =>
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1.0" } } }, undefined, {}, path);

  test("start, initialize, tool call, close, recovery, 404, auth failure", async () => {
    const started = await init("/mcp?local_falcon_api_key=should-not-be-logged");
    expect(started.status).toBe(200);
    const sid = started.headers.get("mcp-session-id")!;
    await started.json();
    await (await send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, sid)).json();
    const call = await send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "listLocalFalconScanReports", arguments: { limit: 3 } } }, sid);
    expect((await call.json()).result.isError).toBeFalsy();

    manager.remove(sid, "evicted");
    const recovered = await send({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }, sid);
    expect(recovered.status).toBe(200);
    await recovered.json();

    expect((await send({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }, "no-such-session")).status).toBe(404);
    expect((await fetch(base + "/mcp", { method: "POST", headers: { authorization: "Bearer", "content-type": "application/json" }, body: "{}" })).status).toBe(401);

    const health = await (await fetch(base + "/healthz")).json();
    expect(health.recorder.enabled).toBe(true);

    await new Promise((r) => setTimeout(r, 50));
    await live.flush(5_000);

    const [s] = await db`select * from sessions where id = ${sid}`;
    expect(s.platform).toBe("Claude Code");
    expect(s.client_name).toBe("claude-code");
    expect(s.transport).toBe("http");
    expect(s.key_in_url).toBe(true);
    expect(s.key_fp).toMatch(/^[0-9a-f]{32}$/);
    expect(s.recoveries).toBe(1);
    expect(s.ended_at).toBeNull();
    expect(s.initialized_at).not.toBeNull();
    expect(s.user_agent).toBe("claude-code/2.1.0");

    const [tc] = await db`select * from tool_calls where session_id = ${sid}`;
    expect(tc.tool).toBe("listLocalFalconScanReports");
    const apiCalls = await db`select * from api_calls where tool_call_id = ${tc.id}`;
    expect(apiCalls.length).toBe(1);
    expect(apiCalls[0].session_id).toBe(sid);

    const kinds = (await db`select kind from events where session_id = ${sid}`).map((e: any) => e.kind).sort();
    expect(kinds).toContain("initialize");
    expect(kinds).toContain("tools_list");
    expect(kinds).toContain("recovered");
    expect((await db`select * from events where kind = 'not_found' and session_id = 'no-such-session'`).length).toBe(1);
    expect((await db`select * from events where kind = 'auth_failed'`).length).toBe(1);
    expect((await db`select * from api_keys where key_fp = ${s.key_fp}`).length).toBe(1);

    const [{ n }] = await db`select count(*)::int as n from tools`;
    expect(n).toBe(63);

    // The key appears nowhere in the database, and the URL key never reached the logs.
    const dump = JSON.stringify(await db`select (select json_agg(e) from events e) as e, (select json_agg(s) from sessions s) as s, (select json_agg(t) from tool_calls t) as t`);
    expect(dump).not.toContain(KEY);
    expect(logs.join("\n")).not.toContain("should-not-be-logged");
    expect(logs.some((l) => l.includes("MCP Request received: POST /mcp (method: initialize)"))).toBe(true);
  });

  test("eviction is an evicted event plus an end with reason evicted", async () => {
    const limit = 2000; // index.ts MAX_SESSIONS default
    for (let i = 0; i <= limit; i++) manager.add(`evict-${i}`, { apiKey: KEY });
    await live.flush(5_000);
    const [e] = await db`select * from events where kind = 'evicted'`;
    expect(e.data.limit).toBe(limit);
    const [s] = await db`select * from sessions where id = ${e.session_id}`;
    expect(s.end_reason).toBe("evicted");
    const [h] = [await live.stats()];
    expect(h.failedInserts).toBe(0);
  });

  test("shutdown: cleanup ends open sessions with reason shutdown", async () => {
    manager.shuttingDown = true;
    await manager.cleanup();
    await live.flush(5_000);
    const [{ n }] = await db`select count(*)::int as n from sessions where id like 'evict-%' and end_reason = 'shutdown'`;
    expect(n).toBe(2000);
  });
});
