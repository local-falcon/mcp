import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// getLocalFalconReport with several comma-separated report keys: one backend
// request, a list reply, no widget grid. External I/O is replaced at the HTTP
// boundary: no test can reach the live API.
const requests: string[] = [];
let responseBody: unknown = { success: true };
mock.module("node-fetch", () => ({
  default: async (url: unknown) => {
    requests.push(String(url));
    const text = JSON.stringify(responseBody);
    return { ok: true, status: 200, json: async () => JSON.parse(text), text: async () => text };
  },
}));
const { getServer } = await import("./server");
const { runWithRequestSource } = await import("./requestSource");
const { REPORT_KEYS_PATTERN, REPORT_SUMMARY_FIELDMASK, TREND_SUMMARY_FIELDMASK, COMPETITOR_SUMMARY_FIELDMASK, KEYWORD_SUMMARY_FIELDMASK, LOCATION_SUMMARY_FIELDMASK, asksForDataPoints, parseReportKeys, severalReportsResult } = await import("./reportPayload");

const A = "ad412d968a25a84";
const B = "bd412d968a25a85";
const C = "cd412d968a25a86";
const active: Array<{ client: Client; server: ReturnType<typeof getServer> }> = [];

async function connect(profile: "normal" | "chatgpt") {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: profile === "chatgpt" ? "chatgpt" : "claude", tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey: "test-only" }]])));
  const client = new Client({ name: "report-keys-test", version: "1" }, {});
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  active.push({ client, server });
  return client;
}

afterEach(async () => {
  for (const { client, server } of active.splice(0)) {
    await client.close();
    await server.close();
  }
  requests.length = 0;
  responseBody = { success: true };
});

const listReply = (extra: Record<string, unknown> = {}) => ({
  success: true,
  data: {
    count: 2, requested: 3,
    reports: [{ report_key: A, arp: "1.50", solv: "80.00" }, { report_key: B, arp: "3.20", saiv: "40.00" }],
    processing: [], unavailable: [], not_processed: [],
    ...extra,
  },
});
const payload = (result: any) => JSON.parse(result.content[0].text);

describe("report key helpers", () => {
  test("the pattern takes one key or up to 50 separated by commas", () => {
    expect(REPORT_KEYS_PATTERN.test(A)).toBe(true);
    expect(REPORT_KEYS_PATTERN.test(`${A},${B}, ${C}`)).toBe(true);
    expect(REPORT_KEYS_PATTERN.test(Array(50).fill(A).join(","))).toBe(true);
    expect(REPORT_KEYS_PATTERN.test(Array(51).fill(A).join(","))).toBe(false);
    expect(REPORT_KEYS_PATTERN.test(`${A},`)).toBe(false);
    expect(REPORT_KEYS_PATTERN.test(`${A},not-a-key`)).toBe(false);
  });

  test("keys are trimmed and de-duplicated in order", () => {
    expect(parseReportKeys(`${A}, ${B},${A}`)).toEqual([A, B]);
    expect(parseReportKeys(A)).toEqual([A]);
  });

  test("only a data_points path counts as asking for grid points", () => {
    expect(asksForDataPoints("arp, data_points.*.rank")).toBe(true);
    expect(asksForDataPoints("data_points")).toBe(true);
    expect(asksForDataPoints("businesses.*.data_points")).toBe(true);
    expect(asksForDataPoints("scans.*.data_points.*.rank")).toBe(true);
    expect(asksForDataPoints("points,arp")).toBe(false);
    expect(asksForDataPoints()).toBe(false);
  });

  test("notes say what to do next and default-field warnings are dropped", () => {
    const reply = { ...listReply({ processing: [C], not_processed: ["dd412d968a25a87"], unavailable: [{ report_key: "ed412d968a25a88", code: 404, message: "x" }] }).data, _warnings: ["Unknown field in fieldmask: saiv"] };
    const shaped = severalReportsResult(reply, true);
    expect(Object.keys(shaped)[0]).toBe("notes");
    expect(shaped.notes).toHaveLength(4);
    expect(shaped.notes.join(" ")).toContain("Do NOT run these scans again");
    expect(shaped._warnings).toBeUndefined();
    expect(shaped.reports).toEqual(reply.reports);
    const asked = severalReportsResult({ ...listReply().data, _warnings: ["Unknown field in fieldmask: typo"] }, false);
    expect(asked.notes).toBeUndefined();
    expect(asked._warnings).toEqual(["Unknown field in fieldmask: typo"]);
  });
});

describe("getLocalFalconReport with several report keys", () => {
  test("one backend request carries every key and the key-figure fields", async () => {
    for (const profile of ["normal", "chatgpt"] as const) {
      responseBody = listReply({ processing: [C] });
      const result: any = await (await connect(profile)).callTool({ name: "getLocalFalconReport", arguments: { reportKey: `${A}, ${B},${C},${A}` } });
      expect(result.isError).toBeFalsy();
      expect(requests).toHaveLength(1);
      const url = new URL(requests[0]);
      expect(url.pathname).toBe("/v1/reports/");
      expect(url.searchParams.get("report_key")).toBe(`${A},${B},${C}`);
      expect(url.searchParams.get("fieldmask")).toBe(REPORT_SUMMARY_FIELDMASK);
      const body = payload(result);
      expect(body.reports.map((report: any) => report.report_key)).toEqual([A, B]);
      expect(body.processing).toEqual([C]);
      expect(body.notes.join(" ")).toContain("still processing");
      // The widget draws one report; a list carries no grid for it.
      expect(result._meta?.["localfalcon/report"]).toBeUndefined();
      requests.length = 0;
    }
  });

  test("a fieldmask is sent as given and applies to each report", async () => {
    responseBody = listReply();
    const result: any = await (await connect("normal")).callTool({ name: "getLocalFalconReport", arguments: { reportKey: `${A},${B}`, fieldmask: "arp,keyword" } });
    expect(new URL(requests[0]).searchParams.get("fieldmask")).toBe("arp,keyword");
    expect(payload(result).notes).toBeUndefined();
  });

  test("grid points are refused for several reports without calling the backend", async () => {
    const result: any = await (await connect("normal")).callTool({ name: "getLocalFalconReport", arguments: { reportKey: `${A},${B}`, fieldmask: "arp,data_points" } });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("one report at a time");
    expect(requests).toHaveLength(0);
  });

  test("a reply that is not a list is an error, not a report", async () => {
    // A backend without multi-key support would answer with something else.
    responseBody = { success: true, data: { report_key: A, arp: "1.50" } };
    const result: any = await (await connect("normal")).callTool({ name: "getLocalFalconReport", arguments: { reportKey: `${A},${B}` } });
    expect(result.isError).toBe(true);
  });

  test("more than 50 keys are refused by the schema", async () => {
    const keys = Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(15, "a")).join(",");
    const result: any = await (await connect("normal")).callTool({ name: "getLocalFalconReport", arguments: { reportKey: keys } }).catch(error => ({ isError: true, content: [{ text: String(error) }] }));
    expect(result.isError).toBe(true);
    expect(requests).toHaveLength(0);
  });

  test("one key still takes the single-report path", async () => {
    responseBody = { success: true, data: { report_key: A, arp: "1.50", data_points: [{ lat: 1, lng: 2 }] } };
    const result: any = await (await connect("normal")).callTool({ name: "getLocalFalconReport", arguments: { reportKey: A } });
    expect(new URL(requests[0]).pathname).toBe(`/v1/reports/${A}`);
    expect(payload(result).report_key).toBe(A);
    expect(result._meta?.["localfalcon/report"]?.data_points).toHaveLength(1);
  });
});

describe("the other report tools with several report keys", () => {
  const TOOLS = [
    { name: "getLocalFalconTrendReport", path: "trend-reports", fields: TREND_SUMMARY_FIELDMASK },
    { name: "getLocalFalconCompetitorReport", path: "competitor-reports", fields: COMPETITOR_SUMMARY_FIELDMASK },
    { name: "getLocalFalconKeywordReport", path: "keyword-reports", fields: KEYWORD_SUMMARY_FIELDMASK },
    { name: "getLocalFalconLocationReport", path: "location-reports", fields: LOCATION_SUMMARY_FIELDMASK },
  ];

  for (const { name, path, fields } of TOOLS) {
    test(`${name}: one backend request to ${path} carries every key and its key-figure fields`, async () => {
      for (const profile of ["normal", "chatgpt"] as const) {
        responseBody = listReply({ not_processed: [C] });
        const result: any = await (await connect(profile)).callTool({ name, arguments: { reportKey: `${A}, ${B},${C},${A}` } });
        expect(result.isError).toBeFalsy();
        expect(requests).toHaveLength(1);
        const url = new URL(requests[0]);
        expect(url.pathname).toBe(`/v1/${path}/`);
        expect(url.searchParams.get("report_key")).toBe(`${A},${B},${C}`);
        expect(url.searchParams.get("fieldmask")).toBe(fields);
        const body = payload(result);
        expect(body.reports.map((report: any) => report.report_key)).toEqual([A, B]);
        // The notes name this tool, not the scan report tool.
        expect(body.notes.join(" ")).toContain(`Call ${name} again with the keys in not_processed`);
        expect(body.notes.join(" ")).not.toContain("getLocalFalconReport ");
        requests.length = 0;
      }
    });

    test(`${name}: a fieldmask is sent as given, and data_points at any depth is refused`, async () => {
      responseBody = listReply();
      const client = await connect("normal");
      await client.callTool({ name, arguments: { reportKey: `${A},${B}`, fieldmask: "report_key,keyword" } });
      expect(new URL(requests[0]).searchParams.get("fieldmask")).toBe("report_key,keyword");
      requests.length = 0;
      const refused: any = await client.callTool({ name, arguments: { reportKey: `${A},${B}`, fieldmask: "keyword,businesses.*.data_points" } });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain(`call ${name} with a single report key`);
      expect(requests).toHaveLength(0);
    });

    test(`${name}: one key still takes the single-report path`, async () => {
      responseBody = { success: true, data: { report_key: A, keyword: "k" } };
      const result: any = await (await connect("normal")).callTool({ name, arguments: { reportKey: A } });
      expect(result.isError).toBeFalsy();
      expect(requests).toHaveLength(1);
      expect(new URL(requests[0]).pathname).toBe(`/v1/${path}/${A}`);
    });

    test(`${name}: the description and the reportKey field say several keys are accepted`, async () => {
      for (const profile of ["normal", "chatgpt"] as const) {
        const tool: any = (await (await connect(profile)).listTools()).tools.find(t => t.name === name);
        expect(tool.description).toContain("Several reports in one call: pass up to 50 report keys separated by commas in reportKey");
        expect(tool.inputSchema.properties.reportKey.description).toMatch(/ For several reports in one call, up to 50 report keys separated by commas\.$/);
        expect(JSON.stringify(tool)).not.toMatch(/purchas|upgrade|pricing|checkout|recharge/i);
      }
    });
  }
});
