/**
 * Code mode: two meta-tools that let a model discover the registered tools and
 * run JavaScript that calls them as functions inside a sandbox (codeSandbox.ts).
 *
 * Registered through the server's own registerTool wrapper so the meta-tools
 * are recorded, catalogued and schema-shared like every other tool. The tool
 * names must never appear as registerTool("...") literals in server.ts:
 * skillsCompliance.test.ts scans that file to enumerate the ChatGPT profile,
 * and code mode is normal-profile only.
 */
import { z } from "zod";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { resolveSandboxLimits, runSandboxedCode, SANDBOX_DEFAULTS, SANDBOX_MAX_TIMEOUT_MS } from "./codeSandbox.js";

/** What server.ts records for every registration; the handler is the recorded wrapper tools/call runs. */
export interface RegisteredToolEntry {
  name: string;
  description: string;
  title?: string;
  annotations: ToolAnnotations;
  schema: z.ZodRawShape;
  handler: (args: Record<string, unknown>, ctx: any) => Promise<CallToolResult> | CallToolResult;
}

export type RegisterToolFn = <S extends z.ZodRawShape>(
  name: string,
  description: string,
  schema: S,
  annotations: ToolAnnotations,
  handler: ToolCallback<S>,
  meta?: Record<string, unknown>,
) => unknown;

export const CODE_MODE_TOOL_NAMES = ["searchLocalFalconTools", "executeLocalFalconCode"] as const;
const [SEARCH_TOOL, EXECUTE_TOOL] = CODE_MODE_TOOL_NAMES;

// Process-level caches keyed by the shared schema shape (see sharedSchema in
// server.ts), so neither conversion is repeated per session or per call.
const objectSchemas = new WeakMap<z.ZodRawShape, z.ZodObject<z.ZodRawShape>>();
const jsonSchemas = new WeakMap<z.ZodRawShape, Record<string, unknown>>();

function objectSchema(entry: RegisteredToolEntry): z.ZodObject<z.ZodRawShape> {
  let schema = objectSchemas.get(entry.schema);
  if (!schema) {
    schema = z.object(entry.schema);
    objectSchemas.set(entry.schema, schema);
  }
  return schema;
}

function jsonSchema(entry: RegisteredToolEntry): Record<string, unknown> {
  let schema = jsonSchemas.get(entry.schema);
  if (!schema) {
    try {
      // The same conversion tools/list performs.
      schema = toJsonSchemaCompat(objectSchema(entry), { strictUnions: true, pipeStrategy: "input" });
    } catch {
      schema = {
        type: "object",
        properties: Object.fromEntries(Object.entries(entry.schema).map(([key, field]) => [key, { description: (field as { description?: string })?.description }])),
      };
    }
    jsonSchemas.set(entry.schema, schema);
  }
  return schema;
}

/** First sentence of a description with markdown stripped, at most 200 characters. */
export function summarize(description: string): string {
  const firstLine = description.split(/\r?\n/).map(line => line.trim()).find(line => line.length > 0) ?? "";
  const plain = firstLine.replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();
  const sentence = /^(.*?[.!?])(?:\s|$)/.exec(plain)?.[1] ?? plain;
  return sentence.length > 200 ? `${sentence.slice(0, 197).trimEnd()}...` : sentence;
}

function formatIssues(error: z.ZodError): string {
  return error.issues.map(issue => (issue.path.length ? `${issue.message} at ${issue.path.join(".")}` : issue.message)).join("\n");
}

function textOf(result: CallToolResult): string {
  return result.content
    .filter((item): item is Extract<CallToolResult["content"][number], { type: "text" }> => item.type === "text")
    .map(item => item.text)
    .join("\n");
}

const SEARCH_SCHEMA = {
  query: z.string().optional().describe("Case-insensitive substring matched against tool names, titles and descriptions."),
  names: z.array(z.string()).optional().describe("Exact tool names to return. Unknown names are listed under `unknown`."),
  detail: z.enum(["summary", "full"]).default("summary").describe("`summary` (default): name, title, flags and a one-line summary. `full`: adds the complete description and the JSON Schema of the arguments."),
  limit: z.coerce.number().int().min(1).max(100).optional().describe("Maximum tools to return. Defaults to all matches."),
};

const EXECUTE_SCHEMA = {
  code: z.string().min(1).max(64_000).describe("JavaScript source. It is the body of an async function: use `await` and `return` the value you want back."),
  timeoutMs: z.coerce.number().int().min(1_000).max(SANDBOX_MAX_TIMEOUT_MS).optional().describe(`Wall-clock limit for this execution in milliseconds. Defaults to ${SANDBOX_DEFAULTS.timeoutMs}.`),
};

const USAGE = `Inside ${EXECUTE_TOOL}, call a tool with \`await lf.<name>({ ...arguments })\`. It returns the parsed JSON the tool would return, or its raw text when that is not JSON.`;

const SEARCH_DESCRIPTION = `Lists the Local Falcon tools that can be called from code in ${EXECUTE_TOOL}, with their names, titles, read-only/destructive/open-world flags and a one-line summary. Use \`query\` or \`names\` to narrow the list and \`detail: "full"\` to get a tool's complete description and argument JSON Schema before writing code against it. Reads nothing from the Local Falcon API.`;

const EXECUTE_DESCRIPTION = `Runs JavaScript in a sandbox where every Local Falcon tool is an async function on the global \`lf\` (alias \`localfalcon\`), e.g. \`const reports = await lf.listLocalFalconScanReports({ limit: 50 })\`. Use it to chain several calls, loop over results, filter and aggregate large reports in code, and return only what the conversation needs instead of pulling whole payloads into context.

How it runs:
- \`code\` is the body of an async function: \`await\` works and the \`return\` value is the result. The result must be JSON-serializable.
- \`lf.<tool>(args)\` takes the same arguments as calling the tool directly and returns its parsed JSON (or raw text). If the tool fails or the arguments are invalid, the call rejects with an Error whose message is the tool's error text.
- \`console.log/info/warn/error/debug\` output is captured and returned in \`logs\`. \`await sleep(ms)\` pauses up to 30 s, e.g. while a scan finishes.
- The sandbox has no \`fetch\`, \`process\`, \`require\`, timers or file access: \`lf\` is the only way out. Use ${SEARCH_TOOL} with \`detail: "full"\` to see a tool's arguments.

Limits (configurable by the operator): ${SANDBOX_DEFAULTS.timeoutMs / 1000} s wall clock by default (\`timeoutMs\` raises it), ${SANDBOX_DEFAULTS.cpuMs / 1000} s of script CPU time, ${SANDBOX_DEFAULTS.memoryLimitBytes / 1024 / 1024} MB of memory, ${SANDBOX_DEFAULTS.maxToolCalls} tool calls per execution, and a ${SANDBOX_DEFAULTS.maxOutputBytes / 1024} KB result.

Credits and approvals: tools called from code behave exactly as when called directly. Scans, campaign runs and business searches spend the account's existing credits every time the code calls them, so guard loops carefully. The seven destructive Google Business Profile operations (deleting posts, media, links or review replies, replacing services, setting attributes, closing a location permanently) still require the user's approval: called from code, they return the usual \`confirmation_required\` preview with a \`confirmationToken\` instead of acting. Confirm with the user, then call again with that token and the same arguments, from code or directly.

Returns JSON: \`{ result, logs, toolCalls: [{ tool, ms, ok }], truncated?, error?: { kind, message, stack? } }\`. \`error.kind\` is \`script\` (your code threw), \`timeout\`, \`aborted\`, \`memory\` or \`sandbox\`.`;

/**
 * Registers the two code-mode tools. Call it after every other tool has been
 * registered: the registry is snapshotted on entry, so the meta-tools never
 * bridge to themselves.
 */
export function registerCodeModeTools(deps: { registerTool: RegisterToolFn; registry: ReadonlyMap<string, RegisteredToolEntry> }): void {
  const bridged = [...deps.registry.values()].filter(entry => !(CODE_MODE_TOOL_NAMES as readonly string[]).includes(entry.name));
  const byName = new Map(bridged.map(entry => [entry.name, entry]));
  const toolNames = bridged.map(entry => entry.name);

  deps.registerTool(
    SEARCH_TOOL,
    SEARCH_DESCRIPTION,
    SEARCH_SCHEMA,
    { title: "Search Tools (Code Mode)", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ query, names, detail, limit }) => {
      let matches = bridged;
      const unknown: string[] = [];
      if (names && names.length > 0) {
        const wanted = new Set(names);
        matches = bridged.filter(entry => wanted.has(entry.name));
        for (const name of names) if (!byName.has(name)) unknown.push(name);
      }
      if (query && query.trim()) {
        const needle = query.trim().toLowerCase();
        matches = matches.filter(entry => `${entry.name}\n${entry.title ?? ""}\n${entry.description}`.toLowerCase().includes(needle));
      }
      if (limit !== undefined) matches = matches.slice(0, limit);
      const tools = matches.map(entry => ({
        name: entry.name,
        title: entry.title,
        readOnly: entry.annotations.readOnlyHint === true,
        destructive: entry.annotations.destructiveHint === true,
        openWorld: entry.annotations.openWorldHint === true,
        summary: summarize(entry.description),
        ...(detail === "full" ? { description: entry.description, inputSchema: jsonSchema(entry) } : {}),
      }));
      const payload = { count: tools.length, total: bridged.length, tools, ...(unknown.length ? { unknown } : {}), usage: USAGE };
      return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
    },
  );

  deps.registerTool(
    EXECUTE_TOOL,
    EXECUTE_DESCRIPTION,
    EXECUTE_SCHEMA,
    { title: "Execute Code (Code Mode)", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async ({ code, timeoutMs }, ctx) => {
      const limits = resolveSandboxLimits(process.env, timeoutMs !== undefined ? { timeoutMs } : undefined);
      const outcome = await runSandboxedCode({
        code,
        toolNames,
        limits,
        signal: ctx.signal,
        callTool: async (name, args, signal) => {
          const entry = byName.get(name);
          if (!entry) throw new Error(`Unknown tool ${name}`);
          const parsed = await objectSchema(entry).safeParseAsync(args);
          if (!parsed.success) throw new Error(`Invalid arguments for tool ${name}:\n${formatIssues(parsed.error)}`);
          // Same session, auth and request identity as the executing call; a
          // signal that ends with the execution. _meta (e.g. the report widget
          // payload) is for the client UI, not for code, and is dropped.
          const result = await entry.handler(parsed.data, { ...ctx, signal, _meta: undefined });
          const text = textOf(result);
          if (result.isError) throw new Error(text || `${name} failed`);
          return text;
        },
      });
      return { content: [{ type: "text", text: JSON.stringify(outcome, null, 2) }], ...(outcome.error ? { isError: true } : {}) };
    },
  );
}
