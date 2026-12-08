// MCP Analytics recorder: what the recorder emits.
//
// The rows mirror the tables in mcp-analytics-db (see the mcp-analytics repo,
// db/001_schema.sql). Links between tables are logical, so one lost row never
// blocks a batch.

export type Platform =
  | "Claude Code"
  | "Claude.ai"
  | "Codex"
  | "ChatGPT"
  | "Cursor"
  | "Meta AI"
  | "Gemini"
  | "Perplexity"
  | "Copilot"
  | "Grok"
  | "Local Falcon API"
  | "Other";

export type EndReason = "closed" | "idle" | "evicted" | "shutdown";

export type EventKind =
  | "initialize"
  | "tools_list"
  | "rpc"
  | "oauth"
  | "gbp_confirm"
  | "evicted"
  | "recovered"
  | "not_found"
  | "auth_failed"
  | "rate_limited"
  | "gap";

export type ToolOutcome = "ok" | "tool_error" | "exception";

export type TableName =
  | "sessions"
  | "api_keys"
  | "tool_calls"
  | "api_calls"
  | "events"
  | "health"
  | "tools"
  | "bodies";

export interface SessionStartedInput {
  id: string;
  transport: "http" | "sse";
  keyFp?: string;
  requestSource?: string;
  profile?: string;
  ip?: string;
  userAgent?: string;
  keyInUrl?: boolean;
  startedAt?: Date;
}

export interface ClientInfo {
  name?: string;
  version?: string;
}

export interface ToolCallInput {
  id: string;
  startedAt: Date;
  sessionId: string;
  tool: string;
  args: unknown;
  /** The CallToolResult returned to the client. Serialized off the request path. */
  response?: unknown;
  outcome: ToolOutcome;
  error?: string;
  durationMs: number;
  scanKey?: string;
  campaignKey?: string;
}

export interface ApiCallInput {
  id: string;
  at: Date;
  toolCallId?: string;
  sessionId?: string;
  method: string;
  path: string;
  status?: number;
  error?: string;
  /**
   * For a 4xx/5xx answer: LF.api's code_desc, plus its gbp_link_status when it
   * sent one ("GBP_NOT_LINKED:no_permission"). Recorded on every such call,
   * not only the body-sampled ones. Transport failures stay in `error`.
   */
  errorCode?: string;
  durationMs: number;
  queueWaitMs?: number;
  attempt: number;
  /** Request body snapshot (query + form/JSON fields). Never headers. */
  requestBody?: string;
  responseBody?: string;
  responseContentType?: string;
}

export interface HealthInput {
  sessions: number;
  sessionLimit: number;
}

export interface ToolCatalogEntry {
  name: string;
  title?: string;
  description?: string;
  readOnly?: boolean;
  spendsCredits: boolean;
  params?: Array<[string, string | undefined]>;
  meta?: Record<string, unknown>;
}

export interface RecorderConfig {
  databaseUrl: string;
  fingerprintSalt: string;
  serverVersion: string;
  instance: string;
  /** Rows plus bodies held in memory, at most. 64 MB. */
  budgetBytes: number;
  /** Bodies larger than this are hashed off the event loop. 4 MB. */
  largeBodyBytes: number;
  /** How often queued rows are written. 2000 ms. */
  flushMs: number;
  /** Starting body sample rate until settings are read. */
  bodySampleRate: number;
  /** How often the settings table is read (kill switch, sample rate). 60000 ms. */
  settingsPollMs: number;
  /** How often a health sample is taken. 30000 ms. */
  healthMs: number;
}

export interface RecorderStats {
  enabled: boolean;
  recording: boolean;
  bodySampleRate: number;
  queueBytes: number;
  queuedRows: number;
  queuedBodies: number;
  droppedRows: number;
  droppedBodies: number;
  gaps: number;
  flushes: number;
  failedInserts: number;
  lastFlushAt?: string;
  lastFlushMs?: number;
  lastError?: string;
}
