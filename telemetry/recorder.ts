import crypto from "crypto";
import net from "net";
import os from "os";
import { v7 as uuidv7 } from "uuid";
import { bodyRef, utcDay, DEFAULT_LARGE_BODY_BYTES } from "./bodies.js";
import { fingerprint, redactConnectLinks, redactConnectLinksInBody, setFingerprintSalt } from "./fingerprint.js";
import { parseSettings, pollSettings, type RecorderSettings } from "./settings.js";
import { Writer, type SessionPatch, type SqlClient } from "./writer.js";
import type {
  ApiCallInput,
  ClientInfo,
  EndReason,
  EventKind,
  HealthInput,
  Platform,
  RecorderConfig,
  RecorderStats,
  SessionStartedInput,
  ToolCallInput,
  ToolCatalogEntry,
} from "./schema.js";

// MCP Analytics recorder.
//
// Off unless MCPA_DATABASE_URL (and MCPA_FP_SALT) are set. Until started,
// `recorder` is a no-op whose `active` is false, and every hook in the MCP
// checks that first, so stdio and npm installs never load the postgres
// package and pay nothing.
//
// Every method is an in-memory push: nothing here awaits Postgres, throws into
// the caller, or changes what the MCP returns.

export interface Recorder {
  /** Started and settings.recording is on. Hooks skip all work when false. */
  readonly active: boolean;
  sessionStarted(e: SessionStartedInput): void;
  sessionInitialized(sessionId: string, client: ClientInfo | undefined, profile?: string, toolsListSha?: string, requestSource?: string): void;
  sessionEnded(sessionId: string, reason: EndReason): void;
  /** Same id restored from a retired binding: the end is cleared and recoveries goes up by one. */
  sessionRecovered(sessionId: string): void;
  toolCall(e: ToolCallInput): void;
  apiCall(e: ApiCallInput): void;
  event(kind: EventKind, sessionId: string | undefined, data: Record<string, unknown>): void;
  apiKeySeen(keyFp: string | undefined): void;
  countStatus(status: number): void;
  /** One draw against settings.body_sample_rate: keep this call's bodies? */
  sampleBodies(): boolean;
  tool(entry: ToolCatalogEntry): void;
  startHealth(provider: () => HealthInput): void;
  flush(timeoutMs: number): Promise<void>;
  stats(): RecorderStats;
}

const NOOP_STATS: RecorderStats = {
  enabled: false, recording: false, bodySampleRate: 0, queueBytes: 0, queuedRows: 0, queuedBodies: 0,
  droppedRows: 0, droppedBodies: 0, gaps: 0, flushes: 0, failedInserts: 0,
};

const noop = (): void => {};

export const NOOP_RECORDER: Recorder = {
  active: false,
  sessionStarted: noop,
  sessionInitialized: noop,
  sessionEnded: noop,
  sessionRecovered: noop,
  toolCall: noop,
  apiCall: noop,
  event: noop,
  apiKeySeen: noop,
  countStatus: noop,
  sampleBodies: () => false,
  tool: noop,
  startHealth: noop,
  flush: async () => {},
  stats: () => NOOP_STATS,
};

/** The process-wide recorder: a no-op until startRecorder() succeeds. */
export let recorder: Recorder = NOOP_RECORDER;

// ── helpers ───────────────────────────────────────────────────────────────

/** JSON text Postgres's jsonb accepts (no \u0000), or null if it can't be serialized. */
export function toJson(value: unknown): string | null {
  if (value === undefined) return null;
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return null;
    return text.includes("\\u0000") ? text.replace(/\\u0000/g, "") : text;
  } catch {
    return JSON.stringify({ _unserializable: true });
  }
}

/** Text Postgres accepts (no NUL), trimmed to max. */
function txt(value: unknown, max = 10_000): string | null {
  if (value === undefined || value === null) return null;
  const s = redactConnectLinks(String(value));
  return (s.includes("\0") ? s.replace(/\0/g, "") : s).slice(0, max);
}

function validIp(ip: string | undefined): string | undefined {
  return ip && net.isIP(ip) ? ip : undefined;
}

function int(n: number | undefined): number | null {
  return typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.min(2_147_483_647, Math.round(n))) : null;
}

/** Bytes of a tool result's text content, without serializing it. */
function approxBytes(result: unknown): number {
  let bytes = 0;
  const content = (result as { content?: Array<{ text?: unknown }> } | undefined)?.content;
  if (Array.isArray(content)) for (const c of content) if (typeof c?.text === "string") bytes += c.text.length;
  return bytes;
}

/**
 * Platform from the client name the MCP is initialized with, then the
 * request source (requestSource.ts). The raw client name is stored too, so
 * this mapping can be refined in the dashboard.
 */
export function platformFor(clientName: string | undefined, requestSource: string | undefined): Platform {
  const name = (clientName ?? "").toLowerCase();
  if (/claude[-_ ]?code/.test(name)) return "Claude Code";
  if (/codex/.test(name)) return "Codex";
  if (/cursor/.test(name)) return "Cursor";
  if (/chatgpt|openai/.test(name)) return "ChatGPT";
  if (/local[-_ ]?falcon/.test(name)) return "Local Falcon API";
  if (/claude|anthropic/.test(name)) return "Claude.ai";
  // Meta AI's connector initializes as "Muse" (keys issued to agent.meta.ai
  // redirects are used by sessions named "Muse" in mcp-analytics, Dec 6 2026).
  if (/^muse/.test(name)) return "Meta AI";
  if (/perplexity/.test(name)) return "Perplexity";
  if (/gemini/.test(name)) return "Gemini";
  if (/copilot/.test(name)) return "Copilot";
  if (/grok/.test(name)) return "Grok";
  switch ((requestSource ?? "").toLowerCase()) {
    case "chatgpt": return "ChatGPT";
    case "claude": return "Claude.ai";
    case "cursor": return "Cursor";
    case "codex": return "Codex";
    case "muse": return "Meta AI";
    // Perplexity initializes as "mcp"; its User-Agent (Perplexity-MCP) gives this label.
    case "perplexity": return "Perplexity";
    case "gemini": return "Gemini";
    case "copilot": return "Copilot";
    // Grok initializes as "connectors-manager"; its User-Agent gives this label.
    case "grok": return "Grok";
    default: return "Other";
  }
}

/** Category guessed from the tool name; editable in the dashboard. */
export function categoryFor(name: string): string {
  if (/Gbp/.test(name)) return "Google Business Profile";
  if (/Guard/.test(name)) return "FalconGuard";
  if (/^run|AtCoordinate$/.test(name)) return "Scans & campaign runs";
  if (/^(list|get)/.test(name)) return "Reports";
  if (/Campaign/.test(name)) return "Campaign setup";
  return "Account & help";
}

// ── tool catalog: once per profile per process ─────────────────────────────

const toolsListShas = new Map<string, string>();
const cataloguedProfiles = new Set<string>();

/** True once this profile's tools were sent to an active recorder. */
export function isCatalogued(profile: string): boolean {
  return cataloguedProfiles.has(profile);
}

export function toolsListShaFor(profile: string): string | undefined {
  return toolsListShas.get(profile);
}

/** Computes the profile's tool-list fingerprint and upserts its tools. Once per profile. */
export function catalogTools(profile: string, entries: ToolCatalogEntry[]): string {
  let sha = toolsListShas.get(profile);
  if (!sha) {
    const canonical = [...entries]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((e) => [e.name, e.title ?? null, e.description ?? null, e.readOnly ?? null, e.spendsCredits, e.params ?? [], e.meta ?? null]);
    sha = crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
    toolsListShas.set(profile, sha);
  }
  if (recorder.active && !cataloguedProfiles.has(profile)) {
    cataloguedProfiles.add(profile);
    for (const entry of entries) recorder.tool(entry);
  }
  return sha;
}

// ── the live recorder ─────────────────────────────────────────────────────

class LiveRecorder implements Recorder {
  private settings: RecorderSettings;
  private stopSettings: (() => void) | undefined;
  private healthTimer: ReturnType<typeof setInterval> | undefined;
  private statusCounts: Record<string, number> = {};
  private evictions = 0;
  private lastLogAt = 0;

  constructor(private readonly cfg: RecorderConfig, readonly writer: Writer) {
    this.settings = { recording: true, bodySampleRate: cfg.bodySampleRate };
  }

  get active(): boolean {
    return this.settings.recording;
  }

  start(): void {
    this.writer.start();
    this.stopSettings = pollSettings(
      (text) => this.writer.query(text),
      (rows) => {
        const next = parseSettings(rows, this.settings);
        if (next.recording !== this.settings.recording || next.bodySampleRate !== this.settings.bodySampleRate) {
          console.error(`[MCPA] settings: recording=${next.recording} body_sample_rate=${next.bodySampleRate}`);
        }
        this.settings = next;
      },
      this.cfg.settingsPollMs,
      (error) => this.log(`[MCPA] could not read settings: ${error instanceof Error ? error.message : String(error)}`),
    );
  }

  /** Recorder log lines go to stderr, at most once a minute. */
  log(message: string): void {
    const now = Date.now();
    if (now - this.lastLogAt < 60_000) return;
    this.lastLogAt = now;
    console.error(message);
  }

  sampleBodies(): boolean {
    const rate = this.settings.bodySampleRate;
    return rate >= 1 || (rate > 0 && Math.random() < rate);
  }

  /** Hashes a body and queues it unless already written today. */
  private async storeBody(data: string | Buffer, contentType: string | undefined): Promise<{ sha: Buffer; bytes: number }> {
    // A connect link is live for 30 minutes: it is never stored (see redactConnectLinks).
    const ref = await bodyRef(redactConnectLinksInBody(data), this.cfg.largeBodyBytes);
    const day = utcDay();
    if (!this.writer.hasBody(day, ref.sha)) this.writer.pushBody(day, ref.sha, ref.data, contentType);
    return { sha: ref.sha, bytes: ref.bytes };
  }

  private session(patch: SessionPatch): void {
    this.writer.pushSession({ serverVersion: this.cfg.serverVersion, ...patch });
  }

  sessionStarted(e: SessionStartedInput): void {
    if (!this.active) return;
    this.session({
      id: e.id,
      transport: e.transport,
      keyFp: e.keyFp,
      requestSource: e.requestSource,
      profile: e.profile,
      platform: platformFor(undefined, e.requestSource),
      ip: validIp(e.ip),
      userAgent: txt(e.userAgent, 1_000) ?? undefined,
      keyInUrl: e.keyInUrl || undefined,
      startedAt: e.startedAt ?? new Date(),
    });
    this.apiKeySeen(e.keyFp);
  }

  sessionInitialized(sessionId: string, client: ClientInfo | undefined, profile?: string, toolsListSha?: string, requestSource?: string): void {
    if (!this.active || !sessionId) return;
    this.session({
      id: sessionId,
      clientName: txt(client?.name, 500) ?? undefined,
      clientVersion: txt(client?.version, 200) ?? undefined,
      platform: platformFor(client?.name, requestSource),
      requestSource,
      profile,
      toolsListSha,
      initializedAt: new Date(),
    });
  }

  sessionEnded(sessionId: string, reason: EndReason): void {
    if (!this.active) return;
    this.session({ id: sessionId, end: { at: new Date(), reason } });
  }

  sessionRecovered(sessionId: string): void {
    if (!this.active) return;
    this.session({ id: sessionId, recoveries: 1, end: "clear" });
    this.event("recovered", sessionId, {});
  }

  toolCall(e: ToolCallInput): void {
    if (!this.active) return;
    const keepBody = e.response !== undefined && this.sampleBodies();
    // Serializing and hashing the response happens after the result has gone back to the client.
    setImmediate(() => {
      this.finishToolCall(e, keepBody).catch((error) => this.log(`[MCPA] tool call not recorded: ${error}`));
    });
  }

  private async finishToolCall(e: ToolCallInput, keepBody: boolean): Promise<void> {
    let sha: Buffer | null = null;
    let bytes = approxBytes(e.response);
    if (keepBody) {
      const json = toJson(e.response);
      if (json !== null) {
        const ref = await this.storeBody(json, "application/json");
        sha = ref.sha;
        bytes = ref.bytes;
      }
    }
    this.writer.push("tool_calls", [
      e.id, e.startedAt, txt(e.sessionId, 200) ?? "unknown", e.tool, toJson(e.args), sha, int(bytes) ?? 0,
      e.outcome, txt(e.error), int(e.durationMs) ?? 0, txt(e.scanKey, 200), txt(e.campaignKey, 200),
    ]);
  }

  apiCall(e: ApiCallInput): void {
    if (!this.active) return;
    setImmediate(() => {
      this.finishApiCall(e).catch((error) => this.log(`[MCPA] API call not recorded: ${error}`));
    });
  }

  private async finishApiCall(e: ApiCallInput): Promise<void> {
    const request = e.requestBody !== undefined ? await this.storeBody(e.requestBody, "application/json") : undefined;
    const response = e.responseBody !== undefined ? await this.storeBody(e.responseBody, e.responseContentType) : undefined;
    this.writer.push("api_calls", [
      e.id, e.at, e.toolCallId ?? null, txt(e.sessionId, 200), e.method, txt(e.path, 1_000) ?? "", int(e.status),
      txt(e.error, 2_000), int(e.durationMs) ?? 0, int(e.queueWaitMs), Math.min(32_767, Math.max(1, e.attempt || 1)),
      request?.sha ?? null, response?.sha ?? null, int(response?.bytes), txt(e.errorCode, 200),
    ]);
  }

  event(kind: EventKind, sessionId: string | undefined, data: Record<string, unknown>): void {
    if (!this.active) return;
    if (kind === "evicted") this.evictions++;
    this.writer.push("events", [uuidv7(), new Date(), txt(sessionId, 200), kind, toJson(data)]);
  }

  apiKeySeen(keyFp: string | undefined): void {
    if (!this.active || !keyFp) return;
    this.writer.pushApiKey(keyFp);
  }

  countStatus(status: number): void {
    if (!this.active) return;
    this.statusCounts[status] = (this.statusCounts[status] ?? 0) + 1;
  }

  tool(entry: ToolCatalogEntry): void {
    if (!this.active) return;
    this.writer.pushTool({
      name: entry.name,
      title: entry.title,
      category: categoryFor(entry.name),
      readOnly: entry.readOnly,
      spendsCredits: entry.spendsCredits,
      version: this.cfg.serverVersion,
    });
  }

  startHealth(provider: () => HealthInput): void {
    if (this.healthTimer) return;
    this.healthTimer = setInterval(() => {
      try {
        this.sampleHealth(provider());
      } catch (error) {
        this.log(`[MCPA] health sample failed: ${error}`);
      }
    }, this.cfg.healthMs);
    this.healthTimer.unref?.();
  }

  sampleHealth(input: HealthInput): void {
    const statuses = this.statusCounts;
    const evictions = this.evictions;
    this.statusCounts = {};
    this.evictions = 0;
    const dropped = this.writer.takeDroppedSinceSample();
    if (!this.active) return;
    const mb = (n: number) => Math.round(n / 1024 / 1024);
    const mem = process.memoryUsage();
    this.writer.push("health", [
      new Date(), this.cfg.instance, mb(mem.rss), mb(mem.heapUsed), input.sessions, input.sessionLimit,
      evictions, JSON.stringify(statuses), int(this.writer.queueBytes()), dropped, this.cfg.serverVersion,
    ]);
  }

  async flush(timeoutMs: number): Promise<void> {
    await this.writer.flush(timeoutMs);
  }

  /** Stops timers and closes the connection. */
  async stop(timeoutMs = 1_000): Promise<void> {
    this.stopSettings?.();
    if (this.healthTimer) clearInterval(this.healthTimer);
    await this.writer.close(timeoutMs);
  }

  setSettings(next: Partial<RecorderSettings>): void {
    this.settings = { ...this.settings, ...next };
  }

  stats(): RecorderStats {
    return {
      enabled: true,
      recording: this.settings.recording,
      bodySampleRate: this.settings.bodySampleRate,
      ...this.writer.stats(),
    };
  }
}

export type { LiveRecorder };

// ── configuration and start ───────────────────────────────────────────────

/**
 * Recorder settings from the environment. Undefined (recorder off) unless
 * MCPA_DATABASE_URL is set; also off, with a warning, if MCPA_FP_SALT is
 * missing, because keys must never be stored unsalted.
 */
export function loadConfig(serverVersion: string, env: NodeJS.ProcessEnv = process.env): RecorderConfig | undefined {
  const databaseUrl = env.MCPA_DATABASE_URL?.trim();
  if (!databaseUrl) return undefined;
  const fingerprintSalt = env.MCPA_FP_SALT ?? "";
  if (fingerprintSalt.length < 16) {
    console.error("[MCPA] MCPA_DATABASE_URL is set but MCPA_FP_SALT is missing or shorter than 16 characters; recording stays off.");
    return undefined;
  }
  return {
    databaseUrl,
    fingerprintSalt,
    serverVersion,
    instance: env.RENDER_INSTANCE_ID || os.hostname(),
    budgetBytes: 64 * 1024 * 1024,
    largeBodyBytes: DEFAULT_LARGE_BODY_BYTES,
    flushMs: 2_000,
    bodySampleRate: 1,
    settingsPollMs: 60_000,
    healthMs: 30_000,
  };
}

/**
 * Starts the recorder. Loads the postgres package only here, so nothing that
 * runs without MCPA_DATABASE_URL ever imports it. Connecting is lazy: a
 * database that is down at startup never delays the MCP.
 */
export async function startRecorder(
  cfg: RecorderConfig,
  deps: { connect?: () => SqlClient } = {},
): Promise<LiveRecorder> {
  setFingerprintSalt(cfg.fingerprintSalt);
  let connect = deps.connect;
  if (!connect) {
    const { default: postgres } = await import("postgres");
    connect = () =>
      postgres(cfg.databaseUrl, {
        max: 1,
        prepare: false,
        idle_timeout: 0,
        connect_timeout: 10,
        unref_sockets: true,
        onnotice: false,
        connection: { application_name: "local-falcon-mcp-recorder", statement_timeout: 15_000 } as any,
      }) as unknown as SqlClient;
  }
  const live: LiveRecorder = new LiveRecorder(
    cfg,
    new Writer({
      connect,
      budgetBytes: cfg.budgetBytes,
      flushMs: cfg.flushMs,
      log: (message) => live.log(message),
    }),
  );
  live.start();
  recorder = live;
  console.error(`[MCPA] recorder on (instance ${cfg.instance}, budget ${Math.round(cfg.budgetBytes / 1024 / 1024)} MB)`);
  return live;
}

/** Starts from env vars, or does nothing. Never throws. */
export async function startRecorderFromEnv(serverVersion: string): Promise<Recorder | undefined> {
  try {
    const cfg = loadConfig(serverVersion);
    if (!cfg) return undefined;
    return await startRecorder(cfg);
  } catch (error) {
    console.error("[MCPA] recorder failed to start; the MCP runs without it:", error);
    recorder = NOOP_RECORDER;
    return undefined;
  }
}

/** Tests only: replace or reset the process-wide recorder. */
export function setRecorderForTests(next: Recorder | undefined): void {
  recorder = next ?? NOOP_RECORDER;
  if (!next) cataloguedProfiles.clear();
}

export { fingerprint };
