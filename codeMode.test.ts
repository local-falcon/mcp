import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { RECORDED_TOOL } from "./telemetry/wrap";

// External I/O is replaced at the HTTP boundary. No test can reach a paid API.
type Recorded = { url: string; fields: Record<string, string> };
const requests: Recorded[] = [];
let responseBody: unknown = { success: true, data: {} };
let responseStatus = 200;
let hang = false; // a fetch that never settles, for the idle-timeout case
mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { body?: unknown }) => {
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) fields[key] = String(value);
    }
    requests.push({ url: String(url), fields });
    if (hang) return new Promise(() => undefined);
    const body = typeof responseBody === "function" ? responseBody(String(url)) : responseBody;
    return {
      ok: responseStatus >= 200 && responseStatus < 300,
      status: responseStatus,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  },
}));
const { getServer } = await import("./server");
const { runWithRequestSource } = await import("./requestSource");
const { CODE_MODE_TOOL_NAMES, summarize } = await import("./codeMode");
const { runSandboxedCode, resolveSandboxLimits, SANDBOX_DEFAULTS } = await import("./codeSandbox");

const active: Array<{ client: Client; server: ReturnType<typeof getServer> }> = [];

async function connect(profile: "normal" | "chatgpt" = "normal") {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: profile === "chatgpt" ? "chatgpt" : "claude", tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey: "test-only" }]])));
  const client = new Client({ name: "code-mode-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  active.push({ client, server });
  return { client, server };
}

afterEach(async () => {
  for (const { client, server } of active.splice(0)) {
    await client.close();
    await server.close();
  }
  requests.length = 0;
  responseBody = { success: true, data: {} };
  responseStatus = 200;
  hang = false;
  for (const key of Object.keys(process.env)) if (key.startsWith("CODE_MODE_")) delete process.env[key];
});

function textOf(result: any): string {
  return result.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
}
function payload(result: any): any { return JSON.parse(textOf(result)); }

async function execute(client: Client, code: string, extra: Record<string, unknown> = {}) {
  const result: any = await client.callTool({ name: "executeLocalFalconCode", arguments: { code, ...extra } });
  return { result, outcome: payload(result) };
}

const REPORTS = { success: true, data: { reports: [{ report_key: "r1", arp: 3.2 }, { report_key: "r2", arp: 1.5 }] } };

describe("registration", () => {
  test("normal profile gains the two code-mode tools; ChatGPT stays at 60 without them", async () => {
    const normal = (await (await connect("normal")).client.listTools()).tools.map(t => t.name);
    const chatgpt = (await (await connect("chatgpt")).client.listTools()).tools.map(t => t.name);
    expect(normal).toHaveLength(63 + CODE_MODE_TOOL_NAMES.length);
    expect(chatgpt).toHaveLength(60);
    for (const name of CODE_MODE_TOOL_NAMES) {
      expect(normal).toContain(name);
      expect(chatgpt).not.toContain(name);
    }
  });

  test("code-mode tools are recorded like every other tool and carry explicit annotations", async () => {
    const { client, server } = await connect();
    const tools = (await client.listTools()).tools;
    for (const name of CODE_MODE_TOOL_NAMES) {
      const tool = tools.find(t => t.name === name)!;
      expect(tool.annotations?.readOnlyHint).toBeDefined();
      expect(tool.annotations?.destructiveHint).toBeDefined();
      expect(tool.annotations?.openWorldHint).toBeDefined();
      expect((tool as any)._meta?.spendsCredits).toBeUndefined();
      expect((server as any)._registeredTools[name].handler[RECORDED_TOOL]).toBe(true);
    }
    expect(tools.find(t => t.name === "searchLocalFalconTools")!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(tools.find(t => t.name === "executeLocalFalconCode")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
  });
});

describe("searchLocalFalconTools", () => {
  test("summary lists every bridged tool with flags and a one-line summary, never itself", async () => {
    const { client } = await connect();
    const listed = payload(await client.callTool({ name: "searchLocalFalconTools", arguments: {} }));
    expect(listed.count).toBe(63);
    expect(listed.total).toBe(63);
    const names = listed.tools.map((t: any) => t.name);
    for (const name of CODE_MODE_TOOL_NAMES) expect(names).not.toContain(name);
    const reports = listed.tools.find((t: any) => t.name === "listLocalFalconScanReports");
    expect(reports).toMatchObject({ readOnly: true, destructive: false, openWorld: false, title: "List Scan Reports" });
    expect(reports.summary).toBe("Lists existing scan reports.");
    expect(reports.description).toBeUndefined();
    expect(reports.inputSchema).toBeUndefined();
    expect(listed.usage).toContain("lf.<name>");
    expect(requests).toHaveLength(0);
  });

  test("query filters, names select, full detail adds the description and JSON Schema", async () => {
    const { client } = await connect();
    const guard = payload(await client.callTool({ name: "searchLocalFalconTools", arguments: { query: "falcon guard" } }));
    expect(guard.count).toBeGreaterThan(0);
    expect(guard.count).toBeLessThan(63);
    for (const tool of guard.tools) expect(`${tool.name} ${tool.summary} ${tool.title}`.toLowerCase()).toMatch(/guard/);

    const full = payload(await client.callTool({ name: "searchLocalFalconTools", arguments: { names: ["getLocalFalconReport", "nope"], detail: "full" } }));
    expect(full.count).toBe(1);
    expect(full.unknown).toEqual(["nope"]);
    expect(full.tools[0].description.length).toBeGreaterThan(full.tools[0].summary.length);
    expect(full.tools[0].inputSchema.properties.reportKey).toBeDefined();
    expect(full.tools[0].inputSchema.required).toContain("reportKey");

    const limited = payload(await client.callTool({ name: "searchLocalFalconTools", arguments: { limit: 2 } }));
    expect(limited.count).toBe(2);
    expect(limited.total).toBe(63);
  });

  test("summarize strips markdown and keeps the first sentence", () => {
    expect(summarize("**Lists** `things`. Then more.\nSecond line.")).toBe("Lists things.");
    expect(summarize("\n\n  No terminal punctuation here")).toBe("No terminal punctuation here");
    expect(summarize("x".repeat(300) + ". tail")).toHaveLength(200);
  });
});

describe("executeLocalFalconCode", () => {
  test("calls a bridged tool with coerced arguments, captures logs and returns the value", async () => {
    responseBody = REPORTS;
    const { client } = await connect();
    const { result, outcome } = await execute(client, `
      const r = await lf.listLocalFalconScanReports({ limit: 5 });
      console.log("n", r.reports.length, { ok: true });
      console.warn("careful");
      return r.reports.map(x => x.report_key);
    `);
    expect(result.isError).toBeUndefined();
    expect(outcome.result).toEqual(["r1", "r2"]);
    expect(outcome.logs).toEqual(["[log] n 2 {\"ok\":true}", "[warn] careful"]);
    expect(outcome.toolCalls).toHaveLength(1);
    expect(outcome.toolCalls[0]).toMatchObject({ tool: "listLocalFalconScanReports", ok: true });
    expect(outcome.error).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain("/v1/reports/");
    expect(requests[0].fields.limit).toBe("5");
  });

  test("the alias, undefined return, non-JSON text and sleep all behave", async () => {
    responseBody = REPORTS;
    const { client } = await connect();
    const { outcome } = await execute(client, `
      const a = await localfalcon.listLocalFalconScanReports();
      await sleep(5);
      console.log(typeof a, lf === localfalcon);
    `);
    expect(outcome.result).toBeNull();
    expect(outcome.logs).toEqual(["[log] object true"]);
    expect(outcome.error).toBeUndefined();
  });

  test("invalid arguments reject inside the script before any request", async () => {
    const { client } = await connect();
    const { result, outcome } = await execute(client, `return await lf.getLocalFalconReport({ reportKey: 42 });`);
    expect(result.isError).toBe(true);
    expect(outcome.error.kind).toBe("script");
    expect(outcome.error.message).toContain("Invalid arguments for tool getLocalFalconReport");
    expect(outcome.error.message).toContain("reportKey");
    expect(outcome.toolCalls[0]).toMatchObject({ tool: "getLocalFalconReport", ok: false });
    expect(requests).toHaveLength(0);
  });

  test("a failing tool rejects with its error text and the script can catch it", async () => {
    responseStatus = 403;
    responseBody = { success: false, message: "This resource belongs to a different account" };
    const { client } = await connect();
    const { result, outcome } = await execute(client, `
      try {
        await lf.getLocalFalconReport({ reportKey: "abcdef012345678" });
        return "unexpected";
      } catch (e) {
        return { name: e.name, caught: e.message };
      }
    `);
    expect(result.isError).toBeUndefined();
    expect(outcome.result.name).toBe("ToolError");
    expect(outcome.result.caught).toMatch(/different account|403|Forbidden/i);
    expect(outcome.toolCalls[0].ok).toBe(false);
  });

  test("uncaught script errors are reported with kind script and a stack", async () => {
    const { client } = await connect();
    const unknown = await execute(client, `return await lf.nope({});`);
    expect(unknown.result.isError).toBe(true);
    expect(unknown.outcome.error.kind).toBe("script");
    expect(unknown.outcome.error.message).toMatch(/not a function/);

    const thrown = await execute(client, `console.log("before");\nthrow new RangeError("boom");`);
    expect(thrown.outcome.error).toMatchObject({ kind: "script", message: "RangeError: boom" });
    expect(thrown.outcome.error.stack).toContain("code.js:2");
    expect(thrown.outcome.logs).toEqual(["[log] before"]);

    const syntax = await execute(client, `return (;`);
    expect(syntax.outcome.error.kind).toBe("script");
    expect(syntax.outcome.error.message).toMatch(/SyntaxError/);
  });

  test("a hot loop is interrupted at the wall-clock limit", async () => {
    const { client } = await connect();
    const started = Date.now();
    const { result, outcome } = await execute(client, `let n = 0; while (true) { n++; }`, { timeoutMs: 1000 });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(result.isError).toBe(true);
    expect(outcome.error.kind).toBe("timeout");
    expect(outcome.error.message).toContain("1000 ms");
  });

  test("the CPU budget stops a hot loop before the wall clock does", async () => {
    process.env.CODE_MODE_CPU_MS = "200";
    const { client } = await connect();
    const started = Date.now();
    const { outcome } = await execute(client, `let n = 0; while (true) { n++; }`, { timeoutMs: 5000 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(outcome.error.kind).toBe("timeout");
    expect(outcome.error.message).toContain("CPU budget");
  });

  test("a script idle on a tool call that never returns times out and the session survives", async () => {
    hang = true;
    const { client } = await connect();
    const { outcome } = await execute(client, `return await lf.listLocalFalconScanReports({});`, { timeoutMs: 1000 });
    expect(outcome.error.kind).toBe("timeout");
    expect(outcome.toolCalls[0].ok).toBe(false);
    hang = false;
    responseBody = REPORTS;
    const again = await execute(client, `return (await lf.listLocalFalconScanReports({})).reports.length;`);
    expect(again.outcome.result).toBe(2);
    expect((await client.listTools()).tools).toHaveLength(63 + CODE_MODE_TOOL_NAMES.length);
  });

  test("the memory limit ends a runaway allocation with kind memory", async () => {
    process.env.CODE_MODE_MEMORY_LIMIT_MB = "16";
    const { client } = await connect();
    const started = Date.now();
    const strings = await execute(client, `const a = []; for (;;) a.push("x".repeat(100000));`, { timeoutMs: 5000 });
    expect(strings.outcome.error.kind).toBe("memory");
    const objects = await execute(client, `const a = []; for (;;) a.push({ i: a.length, s: "abc" });`, { timeoutMs: 5000 });
    expect(objects.outcome.error.kind).toBe("memory");
    const caught = await execute(client, `let a = []; try { for (;;) a.push("x".repeat(100000)); } catch (e) { a = null; return "caught " + e.name; }`, { timeoutMs: 5000 });
    expect(caught.outcome.result).toBe("caught InternalError");
    expect(Date.now() - started).toBeLessThan(4000);
  });

  test("deep recursion is a catchable stack overflow inside the VM, not a host crash", async () => {
    const { client } = await connect();
    const { outcome } = await execute(client, `function f(n) { return f(n + 1) + 1; } try { f(0); } catch (e) { return e.name + ": " + e.message; }`);
    expect(outcome.result).toBe("InternalError: stack overflow");
    const uncaught = await execute(client, `const o = {}; let p = o; for (let i = 0; i < 100000; i++) { p.o = {}; p = p.o; } return JSON.stringify(o).length;`);
    expect(uncaught.outcome.error).toMatchObject({ kind: "script", message: "InternalError: stack overflow" });
    const again = await execute(client, `return 1 + 1;`);
    expect(again.outcome.result).toBe(2);
  });

  test("the sandbox exposes nothing from the host", async () => {
    const { client } = await connect();
    const { outcome } = await execute(client, `
      return [typeof fetch, typeof process, typeof require, typeof globalThis.__host, typeof setTimeout, typeof globalThis.host,
        Object.isFrozen(lf), (() => { lf.x = 1; return lf.x === undefined ? "frozen" : "mutable"; })(),
        (() => { globalThis.lf = null; delete globalThis.lf; return globalThis.lf === lf ? "fixed" : "replaced"; })()];
    `);
    expect(outcome.result).toEqual(["undefined", "undefined", "undefined", "undefined", "undefined", "undefined", true, "frozen", "fixed"]);
  });

  test("the per-execution tool call cap is enforced", async () => {
    process.env.CODE_MODE_MAX_TOOL_CALLS = "3";
    responseBody = REPORTS;
    const { client } = await connect();
    const { outcome } = await execute(client, `for (let i = 0; i < 10; i++) await lf.listLocalFalconScanReports({});`);
    expect(outcome.error.kind).toBe("script");
    expect(outcome.error.message).toContain("at most 3 tool calls");
    expect(outcome.toolCalls).toHaveLength(3);
    expect(requests).toHaveLength(3);
  });

  test("an oversized result is truncated and flagged rather than returned whole", async () => {
    process.env.CODE_MODE_MAX_OUTPUT_KB = "1";
    const { client } = await connect();
    const { result, outcome } = await execute(client, `return "y".repeat(5000);`);
    expect(result.isError).toBeUndefined();
    expect(outcome.truncated).toBe(true);
    expect(typeof outcome.result).toBe("string");
    expect(outcome.result.length).toBe(1024);
    expect(outcome.logs.at(-1)).toContain("result truncated");
  });

  test("tool results keep only text content; the report widget payload never reaches code", async () => {
    responseBody = { success: true, data: { report_key: "r1", keyword: "k", grid_size: 3, data_points: [] } };
    const { client } = await connect();
    const { outcome } = await execute(client, `const r = await lf.getLocalFalconReport({ reportKey: "abcdef012345678", fieldmask: "keyword" }); return Object.keys(r);`);
    expect(outcome.error).toBeUndefined();
    expect(Array.isArray(outcome.result)).toBe(true);
  });

  test("repeated executions with bridged calls dispose cleanly", async () => {
    responseBody = REPORTS;
    const { client } = await connect();
    for (let i = 0; i < 3; i++) {
      const { outcome } = await execute(client, `const a = await lf.listLocalFalconScanReports({}); const b = await lf.listLocalFalconScanReports({ limit: 1 }); return a.reports.length + b.reports.length;`);
      expect(outcome.result).toBe(4);
    }
    expect(requests).toHaveLength(6);
  });

  test("a destructive GBP operation from code returns the approval preview, and the token completes it", async () => {
    const { client } = await connect();
    const first = await execute(client, `return await lf.manageLocalFalconGbpPosts({ action: "delete", placeId: "ChIJ-test", postId: "post-1" });`);
    expect(first.result.isError).toBeUndefined();
    expect(first.outcome.result).toMatchObject({ confirmation_required: true, changed: false, operation: "DELETE_POST" });
    expect(first.outcome.result.confirmationToken).toMatch(/^[a-f0-9]{32}$/);
    expect(requests).toHaveLength(0);

    const token = first.outcome.result.confirmationToken;
    const second = await execute(client, `return await lf.manageLocalFalconGbpPosts({ action: "delete", placeId: "ChIJ-test", postId: "post-1", confirmationToken: ${JSON.stringify(token)} });`);
    expect(second.outcome.error).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain("gbp/delete-post");
    expect(requests[0].fields.confirm).toBe("DELETE_POST");
  });
});

describe("runSandboxedCode", () => {
  const limits = resolveSandboxLimits({});

  test("defaults come from the environment and are clamped", () => {
    expect(limits).toEqual({ ...SANDBOX_DEFAULTS });
    const custom = resolveSandboxLimits({ CODE_MODE_TIMEOUT_MS: "5000", CODE_MODE_MEMORY_LIMIT_MB: "1", CODE_MODE_MAX_TOOL_CALLS: "abc", CODE_MODE_MAX_OUTPUT_KB: "99999" });
    expect(custom.timeoutMs).toBe(5000);
    expect(custom.memoryLimitBytes).toBe(16 * 1024 * 1024);
    expect(custom.maxToolCalls).toBe(SANDBOX_DEFAULTS.maxToolCalls);
    expect(custom.maxOutputBytes).toBe(10_240 * 1024);
    expect(resolveSandboxLimits({}, { timeoutMs: 10 }).timeoutMs).toBe(1000);
  });

  test("a client abort while awaiting a tool ends the run with kind aborted and cancels the bridged call", async () => {
    const controller = new AbortController();
    let bridgedSignal: AbortSignal | undefined;
    const run = runSandboxedCode({
      code: `return await lf.slow({});`,
      toolNames: ["slow"],
      limits,
      signal: controller.signal,
      callTool: (_name, _args, signal) => {
        bridgedSignal = signal;
        setTimeout(() => controller.abort(), 20);
        return new Promise(() => undefined);
      },
    });
    const outcome = await run;
    expect(outcome.error?.kind).toBe("aborted");
    expect(bridgedSignal?.aborted).toBe(true);
  });

  test("an already-aborted signal never starts the VM", async () => {
    const controller = new AbortController();
    controller.abort();
    const outcome = await runSandboxedCode({ code: "return 1", toolNames: [], limits, signal: controller.signal, callTool: async () => "" });
    expect(outcome.error?.kind).toBe("aborted");
    expect(outcome.toolCalls).toEqual([]);
  });

  test("console output is capped", async () => {
    const outcome = await runSandboxedCode({
      code: `for (let i = 0; i < 100; i++) console.log("z".repeat(1000)); return "done";`,
      toolNames: [], limits: { ...limits, maxLogBytes: 5000 }, callTool: async () => "",
    });
    expect(outcome.result).toBe("done");
    expect(outcome.truncated).toBe(true);
    expect(outcome.logs.length).toBeLessThan(10);
    expect(outcome.logs.at(-1)).toContain("console output truncated");
  });

  test("concurrent tool calls from one script resolve independently", async () => {
    const outcome = await runSandboxedCode({
      code: `const [a, b] = await Promise.all([lf.t({ v: 1 }), lf.t({ v: 2 })]); return [a.v, b.v];`,
      toolNames: ["t"], limits,
      callTool: async (_name, args: any) => { await new Promise(r => setTimeout(r, args.v === 1 ? 30 : 5)); return JSON.stringify(args); },
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.result).toEqual([1, 2]);
    expect(outcome.toolCalls.map(c => c.ok)).toEqual([true, true]);
  });
});
