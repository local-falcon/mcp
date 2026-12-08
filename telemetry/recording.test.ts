import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// Local Falcon API stand-in: no network calls leave the test.
let responses: Array<{ status: number; body: unknown }> = [];
const requests: Array<{ url: string; method?: string }> = [];
mock.module("node-fetch", () => ({
  default: async (url: unknown, options: any) => {
    requests.push({ url: String(url), method: options?.method });
    const next = responses.length > 1 ? responses.shift()! : responses[0] ?? { status: 200, body: { success: true, data: {} } };
    const text = JSON.stringify(next.body);
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      headers: { get: (h: string) => (h.toLowerCase() === "content-type" ? "application/json" : null) },
      json: async () => next.body,
      text: async () => text,
    };
  },
}));

const { getServer } = await import("../server");
const { runWithRequestSource } = await import("../requestSource");
const recorderModule = await import("./recorder");
const { startRecorder, setRecorderForTests } = recorderModule;
const { RECORDED_TOOL, apiErrorCode } = await import("./wrap");
type Live = Awaited<ReturnType<typeof startRecorder>>;

const API_KEY = "fixture-secret-key-do-not-store";

class CaptureSql {
  queries: Array<{ text: string; params: unknown[] }> = [];
  async unsafe(text: string, params: unknown[] = []) {
    this.queries.push({ text, params });
    return text.startsWith("select key") ? [] : [];
  }
  async end() {}
  rows(table: string, width: number): unknown[][] {
    const out: unknown[][] = [];
    for (const q of this.queries.filter((q) => q.text.startsWith(`insert into ${table} `))) {
      for (let i = 0; i < q.params.length; i += width) out.push(q.params.slice(i, i + width));
    }
    return out;
  }
}

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
  setRecorderForTests(undefined);
  responses = [];
  requests.length = 0;
});

async function startLive(bodySampleRate = 1): Promise<{ live: Live; sql: CaptureSql }> {
  const sql = new CaptureSql();
  const live = await startRecorder(
    {
      databaseUrl: "postgres://unused", fingerprintSalt: "recording-test-salt-0123", serverVersion: "test", instance: "test",
      budgetBytes: 64 * 1024 * 1024, largeBodyBytes: 4 * 1024 * 1024, flushMs: 60_000, bodySampleRate,
      settingsPollMs: 60_000, healthMs: 60_000,
    },
    { connect: () => sql as any },
  );
  open.push(() => live.stop());
  return { live, sql };
}

async function connect(profile: "normal" | "chatgpt") {
  const server = runWithRequestSource({ value: profile === "chatgpt" ? "chatgpt" : "claude", tier: 4 }, () =>
    getServer(new Map([[undefined as any, { apiKey: API_KEY }]])),
  );
  const client = new Client({ name: "claude-code", version: "2.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  open.push(async () => {
    await client.close();
    await server.close();
  });
  return { server, client };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

describe("every tool is recorded", () => {
  for (const profile of ["normal", "chatgpt"] as const) {
    test(`each tool in tools/list (${profile} profile) is registered through withRecording`, async () => {
      const { server, client } = await connect(profile);
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(50);
      const registry = (server as any)._registeredTools as Record<string, { handler: any }>;
      const unrecorded = tools.map((t) => t.name).filter((name) => registry[name]?.handler?.[RECORDED_TOOL] !== true);
      expect(unrecorded).toEqual([]);
    });
  }

  // getLocalFalconGoogleBusinessLocations is On-Demand (metered separately), but falls
  // back to the 2-credit business search for accounts without On-Demand access.
  test("the four credit-spending tools carry _meta.spendsCredits (coordinate checks record no charge)", async () => {
    const { client } = await connect("normal");
    const { tools } = await client.listTools();
    const spending = tools.filter((t) => (t._meta as any)?.spendsCredits === true).map((t) => t.name).sort();
    expect(spending).toEqual(["getLocalFalconGoogleBusinessLocations", "runLocalFalconCampaign", "runLocalFalconScan", "searchForLocalFalconBusinessLocation"]);
  });
});

describe("a recorded tool call", () => {
  test("results are identical with recording off and on", async () => {
    responses = [{ status: 200, body: { success: true, data: { reports: [{ report_key: "abc" }], count: 1 } } }];
    const off = await (await connect("normal")).client.callTool({ name: "listLocalFalconScanReports", arguments: { limit: 5 } });
    await startLive();
    const on = await (await connect("normal")).client.callTool({ name: "listLocalFalconScanReports", arguments: { limit: 5 } });
    expect(on).toEqual(off);
  });

  test("writes tool_calls, api_calls (linked, with queue wait and attempt), bodies and the tool catalog", async () => {
    const { live, sql } = await startLive();
    responses = [{ status: 200, body: { success: true, data: { reports: [{ report_key: "abc" }], count: 1 } } }];
    const { client } = await connect("normal");
    await client.callTool({ name: "listLocalFalconScanReports", arguments: { limit: 5, keyword: "dentist" } });
    await settle();
    await live.flush(2_000);

    const [toolCall] = sql.rows("tool_calls", 12);
    expect(toolCall[3]).toBe("listLocalFalconScanReports");
    expect(JSON.parse(toolCall[4] as string)).toEqual({ limit: 5, keyword: "dentist" });
    expect(toolCall[7]).toBe("ok");
    expect(Buffer.isBuffer(toolCall[5])).toBe(true);

    const [apiCall] = sql.rows("api_calls", 15);
    expect(apiCall[2]).toBe(toolCall[0]); // tool_call_id
    expect(apiCall[4]).toBe("POST");
    expect(apiCall[5]).toBe("/v1/reports/");
    expect(apiCall[6]).toBe(200);
    expect(typeof apiCall[9]).toBe("number"); // queue_wait_ms
    expect(apiCall[10]).toBe(1); // attempt
    expect(Buffer.isBuffer(apiCall[11])).toBe(true); // request body sha
    expect(Buffer.isBuffer(apiCall[12])).toBe(true); // response body sha

    const bodies = sql.rows("bodies", 5);
    expect(bodies.length).toBe(3); // tool response, API request, API response
    const apiResponse = bodies.find((b) => (b[1] as Buffer).equals(apiCall[12] as Buffer))!;
    expect(JSON.parse((apiResponse[4] as Buffer).toString())).toEqual({ success: true, data: { reports: [{ report_key: "abc" }], count: 1 } });
    const apiRequest = JSON.parse((bodies.find((b) => (b[1] as Buffer).equals(apiCall[11] as Buffer))![4] as Buffer).toString());
    expect(apiRequest.body.keyword).toBe("dentist");

    const tools = sql.rows("tools", 6);
    const scan = tools.find((t) => t[0] === "runLocalFalconScan")!;
    expect(scan[1]).toBe("Run Ranking Scan");
    expect(scan[2]).toBe("Scans & campaign runs");
    expect(scan[4]).toBe(true);
    expect(tools.filter((t) => t[4] === true)).toHaveLength(4);

    // The API key never appears in anything written.
    const everything = JSON.stringify(sql.queries.map((q) => q.params.map((p) => (Buffer.isBuffer(p) ? p.toString() : p))));
    expect(everything).not.toContain(API_KEY);
  });

  test("retries are separate API calls with their own attempt numbers under one tool call", async () => {
    const { live, sql } = await startLive();
    responses = [
      { status: 503, body: { success: false, message: "busy" } },
      { status: 200, body: { success: true, data: { reports: [], count: 0 } } },
    ];
    const { client } = await connect("normal");
    await client.callTool({ name: "listLocalFalconScanReports", arguments: {} });
    await settle();
    await live.flush(2_000);
    const calls = sql.rows("api_calls", 15);
    expect(calls.map((c) => c[10])).toEqual([1, 2]);
    expect(calls.map((c) => c[6])).toEqual([503, 200]);
    // The 503 body was read by the MCP's own error path (res.text()), and is kept.
    expect(Buffer.isBuffer(calls[0][12])).toBe(true);
    expect(new Set(calls.map((c) => c[2])).size).toBe(1);
  });

  test("a tool that returns isError is a tool_error with its message", async () => {
    const { live, sql } = await startLive();
    responses = [{ status: 403, body: { success: false, message: "denied" } }];
    const { client } = await connect("normal");
    await client.callTool({ name: "getLocalFalconReport", arguments: { reportKey: "ad412d968a25a84" } });
    await settle();
    await live.flush(2_000);
    const [toolCall] = sql.rows("tool_calls", 12);
    expect(["tool_error", "exception"]).toContain(toolCall[7]);
    expect(String(toolCall[8])).toContain("Access denied");
  });

  test("concurrent calls keep their own queue wait (rate limiter: 5 per second)", async () => {
    const { live, sql } = await startLive();
    responses = [{ status: 200, body: { success: true, data: { reports: [], count: 0 } } }];
    const { client } = await connect("normal");
    await Promise.all(Array.from({ length: 7 }, () => client.callTool({ name: "listLocalFalconScanReports", arguments: {} })));
    await settle();
    await live.flush(2_000);
    const waits = sql.rows("api_calls", 15).map((c) => c[9] as number);
    expect(waits).toHaveLength(7);
    expect(waits.filter((w) => w >= 500).length).toBeGreaterThanOrEqual(1);
    expect(waits.filter((w) => w < 100).length).toBeGreaterThanOrEqual(4);
  });

  test("credit keys: scan report_key (202 pending), campaign keys, and aiAnalysis in args", async () => {
    const { live, sql } = await startLive();
    const { client } = await connect("normal");
    responses = [{ status: 202, body: { success: true, data: { report_key: "f00dfeedf00dfee" } } }];
    await client.callTool({
      name: "runLocalFalconScan",
      arguments: { placeId: "p1", keyword: "dentist", lat: 1, lng: 2, gridSize: "3", radius: 1, measurement: "mi", platform: "google", aiAnalysis: true },
    });
    responses = [{ status: 200, body: { success: true, data: { message: "Campaign run started" } } }];
    await client.callTool({ name: "runLocalFalconCampaign", arguments: { campaignKey: "camp-run-1" } });
    await client.callTool({ name: "reactivateLocalFalconCampaign", arguments: { campaignKey: "camp-react-1" } });
    await client.callTool({ name: "pauseLocalFalconCampaign", arguments: { campaignKey: "camp-pause-1" } });
    await settle();
    await live.flush(2_000);
    const byTool = new Map(sql.rows("tool_calls", 12).map((r) => [r[3], r]));
    const scan = byTool.get("runLocalFalconScan")!;
    expect(scan[10]).toBe("f00dfeedf00dfee");
    expect(JSON.parse(scan[4] as string).aiAnalysis).toBe(true);
    expect(byTool.get("runLocalFalconCampaign")![11]).toBe("camp-run-1");
    expect(byTool.get("reactivateLocalFalconCampaign")![11]).toBe("camp-react-1");
    expect(byTool.get("pauseLocalFalconCampaign")![11]).toBeNull();
  });

  test("createLocalFalconCampaign records the new campaign's key from its result", async () => {
    const { creditKeys } = await import("./wrap");
    const result = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
    expect(creditKeys("createLocalFalconCampaign", {}, result({ success: true, data: { campaign_key: "c1" } })).campaignKey).toBe("c1");
    expect(creditKeys("createLocalFalconCampaign", {}, result({ data: { report_key: "c2" } })).campaignKey).toBe("c2");
    expect(creditKeys("runLocalFalconScan", {}, result({ message: "timed out" })).scanKey).toBeUndefined();
    expect(creditKeys("getLocalFalconRankingAtCoordinate", {}, result({ report_key: "x" }))).toEqual({});
  });

  test("initialize records the session's client and platform", async () => {
    const { live, sql } = await startLive();
    const { client } = await connect("normal");
    await client.listTools();
    // `recorder` is a live binding: read it through the module, not a destructured copy.
    expect(recorderModule.recorder.active).toBe(true);
    await live.flush(2_000);
    // In-memory transports have no session id, so there is no sessions row to write.
    expect(sql.rows("sessions", 17)).toHaveLength(0);
  });
});

// After the rate-limiter timing test above, so these calls don't use up its 5-per-second window.
describe("LF.api error codes", () => {
  test("an LF.api error keeps its code_desc and GBP reason as error_code, even when the body isn't sampled", async () => {
    const { live, sql } = await startLive(0);
    responses = [{ status: 400, body: { code: 400, code_desc: "GBP_NOT_LINKED", gbp_link_status: "no_permission", success: false, message: "When this user signed in with Google..." } }];
    const { client } = await connect("normal");
    await client.callTool({ name: "getLocalFalconGbpProfile", arguments: { placeId: "ChIJtest" } });
    await settle();
    await live.flush(2_000);
    const [apiCall] = sql.rows("api_calls", 15);
    expect(apiCall[5]).toBe("/v2/gbp/location/");
    expect(apiCall[6]).toBe(400);
    expect(apiCall[7]).toBeNull(); // error: transport failures only
    expect(apiCall[12]).toBeNull(); // response body not sampled, so not kept
    expect(apiCall[14]).toBe("GBP_NOT_LINKED:no_permission");
  });

  test("successful calls carry no error_code, and unsampled ones still record at once", async () => {
    const { live, sql } = await startLive(0);
    responses = [{ status: 200, body: { success: true, data: { reports: [], count: 0 } } }];
    const { client } = await connect("normal");
    await client.callTool({ name: "listLocalFalconScanReports", arguments: {} });
    await settle();
    await live.flush(2_000);
    const [apiCall] = sql.rows("api_calls", 15);
    expect(apiCall[6]).toBe(200);
    expect(apiCall[12]).toBeNull();
    expect(apiCall[14]).toBeNull();
  });

  test("apiErrorCode reads code_desc and the GBP reason, and ignores bodies that aren't LF.api JSON", () => {
    expect(apiErrorCode(JSON.stringify({ code_desc: "GBP_NOT_LINKED", gbp_link_status: "not_managed" }))).toBe("GBP_NOT_LINKED:not_managed");
    expect(apiErrorCode(JSON.stringify({ code_desc: "GBP_REAUTH_REQUIRED" }))).toBe("GBP_REAUTH_REQUIRED");
    expect(apiErrorCode(JSON.stringify({ success: false, message: "busy" }))).toBeUndefined();
    expect(apiErrorCode("<html>502 Bad Gateway</html>")).toBeUndefined();
  });
});
