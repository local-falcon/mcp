import { v7 as uuidv7 } from "uuid";
import { ShaLru } from "./bodies.js";
import type { RecorderStats } from "./schema.js";

// The writer is the only part of the recorder that talks to Postgres.
//
// - One connection. Every flushMs, one multi-row INSERT … ON CONFLICT per table
//   (split only to stay under Postgres's 65,535-parameter limit).
// - Rows and bodies wait in memory under one byte budget. Over budget, bodies
//   go first, then the oldest rows, and a `gap` event says what was lost.
// - A failed insert is kept for one more try, then dropped with a `gap` event.
// - push*() never waits, never throws and never blocks a request.

export interface SqlClient {
  unsafe(query: string, params?: unknown[]): PromiseLike<unknown> & { catch?: unknown };
  end(options?: { timeout?: number }): Promise<void>;
}

export interface WriterOptions {
  connect: () => SqlClient;
  budgetBytes: number;
  flushMs: number;
  /** A single statement taking longer than this counts as failed and resets the connection. */
  queryTimeoutMs?: number;
  /** A single body larger than this is not kept (its hash and size still are). */
  maxBodyBytes?: number;
  log?: (message: string) => void;
}

type RowTable = "tool_calls" | "api_calls" | "events" | "health";
type Table = RowTable | "sessions" | "api_keys" | "tools" | "bodies";

interface Entry<T = unknown[]> {
  seq: number;
  value: T;
  bytes: number;
  tries: number;
  key?: string;
  /** Set on a gap event row: if that row is lost too, its tally goes back into the next gap. */
  gap?: GapTally;
}

export interface SessionPatch {
  id: string;
  keyFp?: string;
  platform?: string;
  clientName?: string;
  clientVersion?: string;
  requestSource?: string;
  profile?: string;
  transport?: string;
  serverVersion?: string;
  toolsListSha?: string;
  ip?: string;
  userAgent?: string;
  keyInUrl?: boolean;
  startedAt?: Date;
  initializedAt?: Date;
  /** "clear" = recovered: the end is cleared. */
  end?: { at: Date; reason: string } | "clear";
  recoveries?: number;
}

export interface ToolRow {
  name: string;
  title?: string;
  category?: string;
  readOnly?: boolean;
  spendsCredits: boolean;
  version: string;
}

interface BodyValue {
  day: string;
  sha: Buffer;
  data: Buffer;
  contentType?: string;
}

const MAX_PARAMS = 60_000;

// JSON travels as text and is cast by Postgres ($n::text::jsonb): postgres.js 4
// encodes each value for the type the server asks for, so a JSON string sent as
// jsonb would be stored as a JSON string scalar.
const MAX_BODY_BATCH_BYTES = 8 * 1024 * 1024;

const SPECS: Record<RowTable, { head: string; casts: string[]; tail: string }> = {
  tool_calls: {
    head: "insert into tool_calls (id, started_at, session_id, tool, args, response_sha, response_bytes, outcome, error, duration_ms, scan_key, campaign_key) values ",
    casts: ["uuid", "timestamptz", "text", "text", "text::jsonb", "bytea", "int", "text", "text", "int", "text", "text"],
    tail: " on conflict do nothing",
  },
  api_calls: {
    head: "insert into api_calls (id, at, tool_call_id, session_id, method, path, status, error, duration_ms, queue_wait_ms, attempt, request_sha, response_sha, response_bytes, error_code) values ",
    casts: ["uuid", "timestamptz", "uuid", "text", "text", "text", "int", "text", "int", "int", "smallint", "bytea", "bytea", "int", "text"],
    tail: " on conflict do nothing",
  },
  events: {
    head: "insert into events (id, at, session_id, kind, data) values ",
    casts: ["uuid", "timestamptz", "text", "text", "text::jsonb"],
    tail: " on conflict do nothing",
  },
  health: {
    head: "insert into health (at, instance, rss_mb, heap_used_mb, sessions, session_limit, evictions, http_status, queue_bytes, dropped_rows, server_version) values ",
    casts: ["timestamptz", "text", "int", "int", "int", "int", "int", "text::jsonb", "int", "int", "text"],
    tail: " on conflict do nothing",
  },
};

const SESSION_CASTS = ["text", "text", "text", "text", "text", "text", "text", "text", "text", "text", "inet", "text", "boolean", "timestamptz", "timestamptz", "timestamptz", "text"];
const SESSION_HEAD =
  "insert into sessions (id, key_fp, platform, client_name, client_version, request_source, profile, transport, server_version, tools_list_sha, ip, user_agent, key_in_url, started_at, initialized_at, ended_at, end_reason) values ";
const SESSION_TAIL = ` on conflict (id) do update set
  key_fp = coalesce(excluded.key_fp, sessions.key_fp),
  -- The platform from initialize (it comes with a client name) wins; a guess from the request source only fills 'Other'.
  platform = case when excluded.client_name is not null and excluded.platform <> 'Other' then excluded.platform
                  when sessions.platform = 'Other' then excluded.platform else sessions.platform end,
  client_name = coalesce(excluded.client_name, sessions.client_name),
  client_version = coalesce(excluded.client_version, sessions.client_version),
  request_source = coalesce(excluded.request_source, sessions.request_source),
  profile = coalesce(excluded.profile, sessions.profile),
  tools_list_sha = coalesce(excluded.tools_list_sha, sessions.tools_list_sha),
  ip = coalesce(sessions.ip, excluded.ip),
  user_agent = coalesce(sessions.user_agent, excluded.user_agent),
  key_in_url = sessions.key_in_url or excluded.key_in_url,
  initialized_at = coalesce(sessions.initialized_at, excluded.initialized_at),
  ended_at = coalesce(excluded.ended_at, sessions.ended_at),
  end_reason = case when excluded.ended_at is not null then excluded.end_reason else sessions.end_reason end`;

/** Recovery: add to recoveries and, when the latest state is "recovered", clear the end. */
const SESSION_RECOVERY = (rows: number) =>
  `update sessions s set recoveries = least(s.recoveries + v.d, 32767),
     ended_at = case when v.c then null else s.ended_at end,
     end_reason = case when v.c then null else s.end_reason end
   from (values ${values(rows, ["text", "int", "boolean"])}) as v(id, d, c) where s.id = v.id`;

function values(rows: number, casts: string[], start = 1): string {
  const out: string[] = [];
  let n = start;
  for (let r = 0; r < rows; r++) {
    out.push("(" + casts.map((c) => `$${n++}::${c}`).join(",") + ")");
  }
  return out.join(",");
}

function sizeOf(params: unknown[]): number {
  let bytes = 32;
  for (const p of params) {
    if (typeof p === "string") bytes += p.length + 8;
    else if (p instanceof Uint8Array) bytes += p.length + 8;
    else bytes += 8;
  }
  return bytes;
}

function nn<T>(v: T | undefined): T | null {
  return v === undefined ? null : v;
}

function mergeSession(older: SessionPatch, newer: SessionPatch): SessionPatch {
  const merged: SessionPatch = { ...older };
  for (const [k, v] of Object.entries(newer)) {
    if (v !== undefined && k !== "recoveries" && k !== "keyInUrl" && k !== "startedAt") (merged as any)[k] = v;
  }
  // A request-source guess never replaces the platform initialize derived from the client name.
  if (older.clientName && !newer.clientName && newer.platform) merged.platform = older.platform;
  merged.keyInUrl = !!(older.keyInUrl || newer.keyInUrl) || undefined;
  merged.startedAt = older.startedAt ?? newer.startedAt;
  merged.recoveries = (older.recoveries ?? 0) + (newer.recoveries ?? 0) || undefined;
  return merged;
}

/** Array queue with an O(1) amortized shift. */
class ListQueue<T> {
  private items: Entry<T>[] = [];
  private head = 0;
  bytes = 0;

  get length(): number {
    return this.items.length - this.head;
  }
  push(entry: Entry<T>): void {
    this.items.push(entry);
    this.bytes += entry.bytes;
  }
  peek(): Entry<T> | undefined {
    return this.items[this.head];
  }
  shift(): Entry<T> | undefined {
    const entry = this.items[this.head];
    if (!entry) return undefined;
    this.items[this.head++] = undefined as any;
    this.bytes -= entry.bytes;
    if (this.head > 1024 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return entry;
  }
  takeAll(): Entry<T>[] {
    const out = this.items.slice(this.head);
    this.items = [];
    this.head = 0;
    this.bytes = 0;
    return out;
  }
  requeueFront(entries: Entry<T>[]): void {
    if (!entries.length) return;
    this.items = entries.concat(this.items.slice(this.head));
    this.head = 0;
    for (const e of entries) this.bytes += e.bytes;
  }
}

/** Keyed queue: a second write to the same key merges into the first (and keeps its age). */
class MapQueue<T> {
  private map = new Map<string, Entry<T>>();
  bytes = 0;
  constructor(private readonly merge: (older: T, newer: T) => T) {}

  get length(): number {
    return this.map.size;
  }
  push(key: string, entry: Entry<T>): void {
    const existing = this.map.get(key);
    if (existing) {
      existing.value = this.merge(existing.value, entry.value);
      return;
    }
    entry.key = key;
    this.map.set(key, entry);
    this.bytes += entry.bytes;
  }
  peek(): Entry<T> | undefined {
    return this.map.values().next().value;
  }
  shift(): Entry<T> | undefined {
    const entry = this.peek();
    if (!entry) return undefined;
    this.map.delete(entry.key!);
    this.bytes -= entry.bytes;
    return entry;
  }
  takeAll(): Entry<T>[] {
    const out = [...this.map.values()];
    this.map = new Map();
    this.bytes = 0;
    return out;
  }
  requeueFront(entries: Entry<T>[]): void {
    if (!entries.length) return;
    const newer = this.map;
    this.map = new Map();
    this.bytes = 0;
    for (const e of entries) {
      this.map.set(e.key!, e);
      this.bytes += e.bytes;
    }
    for (const [key, e] of newer) {
      const failed = this.map.get(key);
      if (failed) failed.value = this.merge(failed.value, e.value);
      else {
        this.map.set(key, e);
        this.bytes += e.bytes;
      }
    }
  }
}

interface GapTally {
  since: Date;
  until: Date;
  rows: Record<string, number>;
  bodies: number;
  bytes: number;
  reasons: Record<string, number>;
  error?: string;
}

export class Writer {
  private readonly rows: Record<RowTable, ListQueue<unknown[]>> = {
    tool_calls: new ListQueue(),
    api_calls: new ListQueue(),
    events: new ListQueue(),
    health: new ListQueue(),
  };
  private readonly sessions = new MapQueue<SessionPatch>(mergeSession);
  private readonly apiKeys = new MapQueue<Date>((a, b) => (b > a ? b : a));
  private readonly tools = new MapQueue<ToolRow>((_a, b) => b);
  private readonly bodies = new ListQueue<BodyValue>();
  private readonly pendingBodies = new Set<string>();
  private readonly writtenBodies = new ShaLru(50_000);

  private seq = 0;
  private inflightBytes = 0;
  private sql: SqlClient | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private flushing: Promise<void> | undefined;
  private gap: GapTally | undefined;

  private droppedRows = 0;
  private droppedBodies = 0;
  private droppedSinceSample = 0;
  private gaps = 0;
  private flushes = 0;
  private failedInserts = 0;
  private lastFlushAt?: Date;
  private lastFlushMs?: number;
  private lastError?: string;

  private readonly queryTimeoutMs: number;
  private readonly maxBodyBytes: number;

  constructor(private readonly opts: WriterOptions) {
    this.queryTimeoutMs = opts.queryTimeoutMs ?? 15_000;
    this.maxBodyBytes = opts.maxBodyBytes ?? Math.floor(opts.budgetBytes / 4);
  }

  // ── queueing (never blocks, never throws) ──────────────────────────────

  push(table: RowTable, params: unknown[]): void {
    const entry: Entry = { seq: ++this.seq, value: params, bytes: sizeOf(params), tries: 0 };
    this.rows[table].push(entry);
    this.enforceBudget();
  }

  pushSession(patch: SessionPatch): void {
    this.sessions.push(patch.id, { seq: ++this.seq, value: patch, bytes: 512, tries: 0 });
    this.enforceBudget();
  }

  pushApiKey(keyFp: string, at: Date = new Date()): void {
    this.apiKeys.push(keyFp, { seq: ++this.seq, value: at, bytes: 96, tries: 0 });
    this.enforceBudget();
  }

  pushTool(row: ToolRow): void {
    this.tools.push(row.name, { seq: ++this.seq, value: row, bytes: 256, tries: 0 });
    this.enforceBudget();
  }

  /** True if this (day, sha) was already written today or is waiting to be. */
  hasBody(day: string, sha: Buffer): boolean {
    const key = `${day}:${sha.toString("hex")}`;
    return this.pendingBodies.has(key) || this.writtenBodies.has(key);
  }

  /** Queues a body unless it was already written today. Returns false if not kept. */
  pushBody(day: string, sha: Buffer, data: Buffer, contentType?: string): boolean {
    const key = `${day}:${sha.toString("hex")}`;
    if (this.pendingBodies.has(key) || this.writtenBodies.has(key)) return true;
    if (data.length > this.maxBodyBytes) {
      this.noteDrop("bodies", 1, data.length, "body_too_large");
      return false;
    }
    this.pendingBodies.add(key);
    this.bodies.push({ seq: ++this.seq, value: { day, sha, data, contentType }, bytes: data.length + 96, tries: 0, key });
    this.enforceBudget();
    return true;
  }

  private queuedBytes(): number {
    let bytes = this.sessions.bytes + this.apiKeys.bytes + this.tools.bytes + this.bodies.bytes;
    for (const q of Object.values(this.rows)) bytes += q.bytes;
    return bytes;
  }

  private enforceBudget(): void {
    let over = this.queuedBytes() + this.inflightBytes - this.opts.budgetBytes;
    if (over <= 0) return;
    // Bodies first, oldest first.
    while (over > 0 && this.bodies.length) {
      const body = this.bodies.shift()!;
      this.pendingBodies.delete(body.key!);
      this.noteDrop("bodies", 1, body.bytes, "budget");
      over -= body.bytes;
    }
    // Then the oldest rows, whatever their table.
    const queues: Array<[string, ListQueue<any> | MapQueue<any>]> = [
      ...Object.entries(this.rows),
      ["sessions", this.sessions],
      ["api_keys", this.apiKeys],
      ["tools", this.tools],
    ];
    while (over > 0) {
      let oldest: [string, ListQueue<any> | MapQueue<any>] | undefined;
      for (const q of queues) {
        const head = q[1].peek();
        if (head && (!oldest || head.seq < oldest[1].peek()!.seq)) oldest = q;
      }
      if (!oldest) break;
      const dropped = oldest[1].shift()!;
      if (dropped.gap) this.restoreGap(dropped.gap);
      else this.noteDrop(oldest[0], 1, dropped.bytes, "budget");
      over -= dropped.bytes;
    }
  }

  private noteDrop(table: string, count: number, bytes: number, reason: string, error?: string): void {
    if (table === "bodies") this.droppedBodies += count;
    else {
      this.droppedRows += count;
      this.droppedSinceSample += count;
    }
    const now = new Date();
    const gap = (this.gap ??= { since: now, until: now, rows: {}, bodies: 0, bytes: 0, reasons: {} });
    gap.until = now;
    if (table === "bodies") gap.bodies += count;
    else gap.rows[table] = (gap.rows[table] ?? 0) + count;
    gap.bytes += bytes;
    gap.reasons[reason] = (gap.reasons[reason] ?? 0) + count;
    if (error) gap.error = error.slice(0, 500);
  }

  /** A gap row that could not be written: fold its tally into the next gap. */
  private restoreGap(lost: GapTally, error?: string): void {
    this.gaps--;
    const gap = this.gap;
    if (!gap) {
      this.gap = { ...lost, rows: { ...lost.rows }, reasons: { ...lost.reasons }, error: error ?? lost.error };
      return;
    }
    gap.since = lost.since < gap.since ? lost.since : gap.since;
    for (const [t, n] of Object.entries(lost.rows)) gap.rows[t] = (gap.rows[t] ?? 0) + n;
    for (const [r, n] of Object.entries(lost.reasons)) gap.reasons[r] = (gap.reasons[r] ?? 0) + n;
    gap.bodies += lost.bodies;
    gap.bytes += lost.bytes;
    gap.error ??= error ?? lost.error;
  }

  // ── flushing ────────────────────────────────────────────────────────────

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.flushOnce().catch(() => {});
    }, this.opts.flushMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One pass over every table. Concurrent callers share the pass in progress. */
  flushOnce(): Promise<void> {
    if (!this.flushing) {
      this.flushing = this.runFlush().finally(() => {
        this.flushing = undefined;
      });
    }
    return this.flushing;
  }

  /** Flushes until the queue is empty or timeoutMs has passed. Used at shutdown. */
  async flush(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    });
    const drain = (async () => {
      if (this.flushing) await this.flushing.catch(() => {});
      for (let pass = 0; pass < 3 && Date.now() < deadline; pass++) {
        await this.flushOnce().catch(() => {});
        if (this.queuedRows() === 0 && this.bodies.length === 0 && !this.gap) break;
      }
    })();
    await Promise.race([drain, expired]);
    clearTimeout(timer);
  }

  async close(timeoutMs = 5_000): Promise<void> {
    this.stop();
    const sql = this.sql;
    this.sql = undefined;
    if (sql) await sql.end({ timeout: Math.ceil(timeoutMs / 1000) }).catch(() => {});
  }

  /** Runs one statement on the writer's connection (the settings poll uses this too). */
  async query(text: string, params: unknown[] = []): Promise<any> {
    const sql = (this.sql ??= this.opts.connect());
    const pending = Promise.resolve(sql.unsafe(text, params));
    // A query that loses the race below may still reject later; never let that go unhandled.
    pending.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`query timed out after ${this.queryTimeoutMs} ms`));
      }, this.queryTimeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([pending, timeout]);
    } finally {
      clearTimeout(timer);
      if (timedOut) this.resetConnection(sql);
    }
  }

  private resetConnection(sql: SqlClient): void {
    if (this.sql === sql) this.sql = undefined;
    sql.end({ timeout: 0 }).catch(() => {});
  }

  private async runFlush(): Promise<void> {
    const started = Date.now();
    this.flushes++;
    this.takeGapRow();
    await this.flushCoalesced("api_keys", this.apiKeys, (batch) => this.insertApiKeys(batch));
    await this.flushCoalesced("sessions", this.sessions, (batch) => this.insertSessions(batch));
    await this.flushCoalesced("tools", this.tools, (batch) => this.insertTools(batch));
    for (const table of ["tool_calls", "api_calls", "events", "health"] as RowTable[]) {
      await this.flushRows(table);
    }
    await this.flushBodies();
    this.lastFlushAt = new Date();
    this.lastFlushMs = Date.now() - started;
  }

  private takeGapRow(): void {
    const gap = this.gap;
    if (!gap) return;
    this.gap = undefined;
    this.gaps++;
    const data = {
      since: gap.since.toISOString(),
      until: gap.until.toISOString(),
      rows: gap.rows,
      bodies: gap.bodies,
      bytes: gap.bytes,
      reasons: gap.reasons,
      ...(gap.error ? { error: gap.error } : {}),
    };
    // Straight into the events queue, ahead of the budget: it is what explains the loss.
    this.rows.events.requeueFront([{ seq: 0, value: [uuidv7(), new Date(), null, "gap", JSON.stringify(data)], bytes: 256, tries: 0, gap }]);
  }

  private async flushRows(table: RowTable): Promise<void> {
    const queue = this.rows[table];
    if (!queue.length) return;
    const batch = queue.takeAll();
    const spec = SPECS[table];
    const perChunk = Math.max(1, Math.floor(MAX_PARAMS / spec.casts.length));
    await this.inChunks(table, batch, perChunk, Infinity, queue, async (chunk) => {
      const params: unknown[] = [];
      for (const e of chunk) params.push(...e.value);
      await this.query(spec.head + values(chunk.length, spec.casts) + spec.tail, params);
    });
  }

  private async flushBodies(): Promise<void> {
    if (!this.bodies.length) return;
    const batch = this.bodies.takeAll();
    await this.inChunks(
      "bodies",
      batch,
      Math.floor(MAX_PARAMS / 5),
      MAX_BODY_BATCH_BYTES,
      this.bodies,
      async (chunk) => {
        const params: unknown[] = [];
        for (const e of chunk) params.push(e.value.day, e.value.sha, e.value.data.length, nn(e.value.contentType), e.value.data);
        await this.query(
          "insert into bodies (day, sha256, bytes, content_type, data) values " +
            values(chunk.length, ["date", "bytea", "int", "text", "bytea"]) +
            " on conflict do nothing",
          params,
        );
      },
      (chunk) => {
        for (const e of chunk) {
          this.pendingBodies.delete(e.key!);
          this.writtenBodies.add(e.key!);
        }
      },
    );
  }

  private async flushCoalesced<T>(
    table: string,
    queue: MapQueue<T>,
    insert: (batch: Entry<T>[]) => Promise<void>,
  ): Promise<void> {
    if (!queue.length) return;
    const batch = queue.takeAll();
    const perChunk = table === "sessions" ? Math.floor(MAX_PARAMS / SESSION_CASTS.length) : Math.floor(MAX_PARAMS / 6);
    await this.inChunks(table, batch, perChunk, Infinity, queue, insert);
  }

  /**
   * Inserts entries chunk by chunk. A chunk that fails is kept for one more
   * try (requeued ahead of newer entries); a chunk that already had its retry
   * is dropped and counted in the next gap event.
   */
  private async inChunks<T>(
    table: string,
    batch: Entry<T>[],
    maxRows: number,
    maxBytes: number,
    queue: ListQueue<T> | MapQueue<T>,
    insert: (chunk: Entry<T>[]) => Promise<void>,
    onSuccess?: (chunk: Entry<T>[]) => void,
  ): Promise<void> {
    let i = 0;
    const requeue: Entry<T>[] = [];
    while (i < batch.length) {
      const chunk: Entry<T>[] = [];
      let bytes = 0;
      while (i < batch.length && chunk.length < maxRows && (chunk.length === 0 || bytes + batch[i].bytes <= maxBytes)) {
        bytes += batch[i].bytes;
        chunk.push(batch[i++]);
      }
      this.inflightBytes += bytes;
      try {
        await insert(chunk);
        onSuccess?.(chunk);
      } catch (error) {
        this.failedInserts++;
        const message = error instanceof Error ? error.message : String(error);
        this.lastError = `${table}: ${message}`.slice(0, 500);
        this.opts.log?.(`[MCPA] insert into ${table} failed (${chunk.length} rows): ${message}`);
        for (const e of chunk) {
          if (e.tries >= 1) {
            if (table === "bodies") this.pendingBodies.delete(e.key!);
            if (e.gap) this.restoreGap(e.gap, message);
            else this.noteDrop(table, 1, e.bytes, "insert_failed", message);
          } else {
            e.tries++;
            requeue.push(e);
          }
        }
      } finally {
        this.inflightBytes -= bytes;
      }
    }
    queue.requeueFront(requeue as any);
    if (requeue.length) this.enforceBudget();
  }

  private async insertApiKeys(batch: Entry<Date>[]): Promise<void> {
    const params: unknown[] = [];
    for (const e of batch) params.push(e.key, e.value, e.value);
    await this.query(
      "insert into api_keys (key_fp, first_seen_at, last_seen_at) values " +
        values(batch.length, ["text", "timestamptz", "timestamptz"]) +
        " on conflict (key_fp) do update set last_seen_at = greatest(api_keys.last_seen_at, excluded.last_seen_at)",
      params,
    );
  }

  private async insertTools(batch: Entry<ToolRow>[]): Promise<void> {
    const params: unknown[] = [];
    for (const { value: t } of batch) params.push(t.name, nn(t.title), nn(t.category), nn(t.readOnly), t.spendsCredits, t.version);
    await this.query(
      "insert into tools (name, title, category, read_only, spends_credits, first_seen_version) values " +
        values(batch.length, ["text", "text", "text", "boolean", "boolean", "text"]) +
        ` on conflict (name) do update set title = excluded.title, read_only = excluded.read_only,
          spends_credits = tools.spends_credits or excluded.spends_credits, last_seen_at = now()`,
      params,
    );
  }

  private async insertSessions(batch: Entry<SessionPatch>[]): Promise<void> {
    const params: unknown[] = [];
    const recoveries: unknown[] = [];
    let recoveryRows = 0;
    for (const { value: s } of batch) {
      const ended = s.end && s.end !== "clear" ? s.end : undefined;
      params.push(
        s.id, nn(s.keyFp), s.platform ?? "Other", nn(s.clientName), nn(s.clientVersion), nn(s.requestSource),
        nn(s.profile), s.transport ?? "http", s.serverVersion ?? "unknown", nn(s.toolsListSha), nn(s.ip),
        nn(s.userAgent), !!s.keyInUrl, s.startedAt ?? new Date(), nn(s.initializedAt), ended ? ended.at : null,
        ended ? ended.reason : null,
      );
      if (s.recoveries || s.end === "clear") {
        recoveries.push(s.id, s.recoveries ?? 0, s.end === "clear");
        recoveryRows++;
      }
    }
    await this.query(SESSION_HEAD + values(batch.length, SESSION_CASTS) + SESSION_TAIL, params);
    if (recoveryRows) await this.query(SESSION_RECOVERY(recoveryRows), recoveries);
  }

  // ── reporting ───────────────────────────────────────────────────────────

  queuedRows(): number {
    let n = this.sessions.length + this.apiKeys.length + this.tools.length;
    for (const q of Object.values(this.rows)) n += q.length;
    return n;
  }

  /** Rows dropped since the previous call (for the 30 s health sample). */
  takeDroppedSinceSample(): number {
    const n = this.droppedSinceSample;
    this.droppedSinceSample = 0;
    return n;
  }

  queueBytes(): number {
    return this.queuedBytes() + this.inflightBytes;
  }

  stats(): Omit<RecorderStats, "enabled" | "recording" | "bodySampleRate"> {
    return {
      queueBytes: this.queueBytes(),
      queuedRows: this.queuedRows(),
      queuedBodies: this.bodies.length,
      droppedRows: this.droppedRows,
      droppedBodies: this.droppedBodies,
      gaps: this.gaps + (this.gap ? 1 : 0),
      flushes: this.flushes,
      failedInserts: this.failedInserts,
      lastFlushAt: this.lastFlushAt?.toISOString(),
      lastFlushMs: this.lastFlushMs,
      lastError: this.lastError,
    };
  }
}
