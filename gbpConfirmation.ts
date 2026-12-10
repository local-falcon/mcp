import crypto from "crypto";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ErrorCode, McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";

// ════════════════════════════════════════════════════════════════════════════
// Human confirmation gate for destructive Google Business Profile writes
// ════════════════════════════════════════════════════════════════════════════
//
// The Local Falcon API demands a literal confirmation token (DELETE_POST,
// REPLACE_SERVICES, ...) on its destructive /gbp/* endpoints. localfalcon.ts
// supplies those tokens itself, so from the API's point of view the caller has
// always "confirmed" — which is exactly the safeguard an AI model should not be
// able to satisfy on its own. This module puts a human back in the loop before
// any of those seven operations is sent, without changing what the API sees.
//
// An eighth operation, CLEAR_OR_REPLACE_FIELDS, has no API token at all: the
// profile tool's `clear` and `replace` parameters (action 'details' and action
// 'hours') erase a field or overwrite it wholesale, and the API accepts them as
// they come. Approval for those is enforced here only (see profileFieldWipe).
//
// Three paths, chosen by what the connected client can do:
//
//   1. Elicitation dialog (hard gate). If the client declared `elicitation.form`
//      in its initialize capabilities, the server asks the client to show the
//      user an approval dialog and proceeds only on an explicit accept. The
//      model never sees or answers the dialog.
//
//   2. Preview → token (in-conversation confirm step). Clients that cannot show
//      a dialog get a preview describing the exact operation plus a
//      server-minted confirmationToken bound to a hash of the arguments. The
//      tool must be called again with identical arguments and the token. Tokens
//      are signed, bound to the account's API key, single-use, and expire after
//      DEFAULT_TOKEN_TTL_MS, so a stale or altered request can never be approved
//      "half-specified". They are not tied to the MCP session: clients routinely
//      reconnect between the preview and the approval, and a per-session token
//      store refused every such approval.
//
//   3. Preview → identical call (same step, without the token). A client whose
//      stored copy of the tool inputs predates confirmationToken cannot send
//      the field at all: its own tooling refuses it before the call leaves
//      (Meta AI's Muse, observed 2026-12-10). For the request sources named in
//      GBP_REPEAT_CONFIRM_SOURCES (default: muse) the preview carries no token
//      and the identical call, sent again between REPEAT_MIN_GAP_MS and the
//      token TTL later, is the approval. It is bound to the same account and
//      the same arguments and is used up once accepted. This is weaker than a
//      token: a token cannot be produced by repeating a call, so an assistant
//      that repeats itself without asking would be approved here. It is meant
//      for a client that puts its own approval prompt in front of every write,
//      but it is selected by the request source the client declares, which is
//      not proof of that. (It is no security boundary either way: whoever
//      holds the API key can call the API directly.) Every other client keeps
//      paths 1 and 2 unchanged.
//
// Path 1 falls back to path 2 when the dialog goes unanswered for the elicit
// timeout, or the request fails. Advertising elicitation does not guarantee the
// request can be delivered: on 2026-09-28 the claude.ai connector proxy in front
// of Claude Code passed the client's elicitation capability through to staging
// but never relayed the server's request, so every destructive call there hung
// until the client gave up. Refusing in that case would make those actions
// unusable; falling back keeps the model-mediated confirm step. No answer is
// never treated as approval: the SDK cancels the dialog request on timeout
// (notifications/cancelled), a late accept lands on a request id the server has
// already forgotten, and by then this call has already returned the preview.
//
// The timeout is short on the remote transports, where a proxy may sit in the
// path, and longer on STDIO, where delivery is one pipe and a human needs time
// to read the summary. GBP_CONFIRM_TIMEOUT_MS overrides both.
//
// Transport note: the elicitation is sent via server.server.elicitInput(),
// never via ctx.sendRequest(). The latter tags the request with
// relatedRequestId, and in Streamable HTTP with enableJsonResponse (index.ts)
// such a request is never written. Untagged requests ride the standalone GET
// stream, which the HTTP handler exposes.
//
// Results never throw and never carry `success:false` or `isError`, so the
// ChatGPT profile wrapper (chatgptPolicy.ts) passes them through untouched.
// Every decision is logged to stderr as "[gbp-confirm] ..." so two clients that
// behave differently can be compared from the server logs alone.

export type GbpConfirmOperation =
  | "DELETE_POST"
  | "DELETE_MEDIA"
  | "DELETE_REPLY"
  | "DELETE_LINK"
  | "REPLACE_SERVICES"
  | "CLOSED_PERMANENTLY"
  | "SET_ATTRIBUTES"
  | "CLEAR_OR_REPLACE_FIELDS";

/** The slice of McpServer the gate needs. `McpServer` satisfies it via `.server`. */
export type GateServer = { server: Pick<Server, "getClientCapabilities" | "elicitInput" | "transport"> };

export interface GateOptions {
  /** Clock, injectable for expiry tests. */
  now?: () => number;
  tokenTtlMs?: number;
  /** Fixed dialog timeout; otherwise GBP_CONFIRM_TIMEOUT_MS, else the per-transport default. */
  elicitTimeoutMs?: number;
  /**
   * The client cannot send confirmationToken: accept the identical call, sent
   * again after the preview, as the approval. See repeatConfirmsFor.
   */
  repeatConfirms?: boolean;
}

export interface GateRequest {
  tool: string;
  operation: GbpConfirmOperation;
  /** The full parsed tool arguments, including any confirmationToken. */
  args: Record<string, unknown>;
  /** The account's API key, which the token is bound to. Never logged. */
  apiKey: string;
  signal?: AbortSignal;
}

/** How an approved call was approved: a redeemed token, the approval dialog, or the identical call repeated. */
export type ApprovalRoute = "token" | "dialog" | "repeat";

export type GateOutcome = { approved: true; via: ApprovalRoute } | { approved: false; result: CallToolResult };

export const DEFAULT_TOKEN_TTL_MS = 10 * 60_000;
/** HTTP/SSE: a connector proxy may advertise elicitation it cannot deliver, so give up fast. */
export const DEFAULT_REMOTE_ELICIT_TIMEOUT_MS = 10_000;
/** STDIO and in-process: delivery is guaranteed, so leave time to read and click. */
export const DEFAULT_LOCAL_ELICIT_TIMEOUT_MS = 45_000;

export const CANCELLED_TEXT =
  "Cancelled by the user. Nothing was changed on the Google Business Profile. Do not retry unless the user asks again.";
export const PREVIEW_INSTRUCTIONS =
  "Show the summary and warning to the user and wait for their explicit approval. Only after the user approves, call this tool again with exactly the same arguments plus this confirmationToken. Never approve on the user's behalf. If the user declines, do not call again.";

/** A repeat sooner than this after its preview is a retry, not an answer from a person. */
export const REPEAT_MIN_GAP_MS = 3_000;
export const REPEAT_INSTRUCTIONS =
  "Show the summary and warning to the user. If they say yes, call this tool again with exactly the same arguments; that second call makes the change. Do not call again unless they say yes.";
export const REPEAT_TOO_SOON_NOTE =
  "The same request arrived again before the user could have answered, so nothing was changed. Show the summary and warning to the user and wait for their approval before calling again.";
export const REPEAT_ALREADY_APPROVED_NOTE =
  "An identical request was approved a short time ago and may already have taken effect: check the profile before asking the user again. This call changed nothing.";

/**
 * Whether sessions from this request source confirm by repeating the call.
 * GBP_REPEAT_CONFIRM_SOURCES: unset or empty means `muse`; `off` (or `none`,
 * `false`, `0`, `disabled`) means none; otherwise a comma-separated list of
 * request sources (requestSource.ts).
 */
const REPEAT_OFF_VALUES = new Set(["off", "none", "false", "0", "disabled"]);

export function repeatConfirmsFor(requestSource: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const source = requestSource.trim().toLowerCase();
  if (!source) return false;
  const raw = env.GBP_REPEAT_CONFIRM_SOURCES?.trim().toLowerCase();
  if (raw && REPEAT_OFF_VALUES.has(raw)) return false;
  const sources = raw ? raw.split(",").map((entry) => entry.trim()).filter(Boolean) : ["muse"];
  return sources.includes(source);
}

type TokenRejection = "unknown" | "expired" | "mismatch" | "used";
type PromptFallback = "timed_out" | "failed";

const REJECTION_NOTE: Record<TokenRejection, string> = {
  unknown: "not recognised (invalid, or issued by another server or account). A new token was issued. This call changed nothing.",
  expired: "expired. A new token was issued. This call changed nothing.",
  mismatch: "issued for different arguments. A new token was issued. This call changed nothing.",
  used: "already used. The earlier approved call may have taken effect: check the profile before trying again. A new token was issued.",
};

export interface OperationDescription {
  summary: string;
  warning: string;
  details: Record<string, unknown>;
}

// ── Describers ──────────────────────────────────────────────────────────────
// Built from the tool arguments only. The place ID is the only location
// identifier available without a further API call; the surrounding
// conversation supplies the business name.

const MAX_LISTED = 10;

function ident(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "(unspecified)";
}

function fmt(value: unknown): string {
  return value !== null && typeof value === "object" ? JSON.stringify(value) : String(value);
}

function listed(items: unknown[], render: (item: any) => string): string {
  const shown = items.slice(0, MAX_LISTED).map(render);
  return items.length > MAX_LISTED ? `${shown.join(", ")}, … (+${items.length - MAX_LISTED} more)` : shown.join(", ");
}

function attributeHint(attr: any): string {
  const parts: string[] = [];
  if (Array.isArray(attr?.values) && attr.values.length) parts.push(`=${attr.values.map(fmt).join("|")}`);
  if (Array.isArray(attr?.set_values) && attr.set_values.length) parts.push(`+${attr.set_values.map(fmt).join("|")}`);
  if (Array.isArray(attr?.unset_values) && attr.unset_values.length) parts.push(`-${attr.unset_values.map(fmt).join("|")}`);
  if (Array.isArray(attr?.uris) && attr.uris.length) parts.push(`uris=${attr.uris.map(fmt).join("|")}`);
  return parts.join(" ");
}

// ── Clears and wholesale replaces on the profile tool ───────────────────────

/** Comma-separated field names: trimmed, empty entries dropped, repeats dropped. */
function fieldList(value: unknown): string[] {
  const names: string[] = [];
  for (const part of Array.isArray(value) ? value : [value]) {
    if (typeof part !== "string") continue;
    for (const name of part.split(",")) {
      const trimmed = name.trim();
      if (trimmed && !names.includes(trimmed)) names.push(trimmed);
    }
  }
  return names;
}

/**
 * The fields an updateLocalFalconGbpProfile call would erase (`clear`) or
 * overwrite wholesale (`replace`). Applies to action 'details' and action
 * 'hours', the two that take those parameters. Undefined when the call names no
 * field in either, which is an ordinary merge edit and is not gated.
 *
 * The backend splits and trims the same way, and then accepts only its own field
 * names, so this can only catch more than the backend would act on.
 */
export function profileFieldWipe(args: Record<string, unknown>): { clear: string[]; replace: string[] } | undefined {
  if (args.action !== "details" && args.action !== "hours") return undefined;
  const clear = fieldList(args.clear);
  const replace = fieldList(args.replace);
  return clear.length || replace.length ? { clear, replace } : undefined;
}

const WIPE_WARNING = "A cleared field is emptied. A replaced field keeps only what is sent in this call; anything else in it is removed.";

function describeFieldWipe(a: Record<string, any>): OperationDescription {
  const hours = a.action === "hours";
  const { clear, replace } = profileFieldWipe(a) ?? { clear: [], replace: [] };
  // Action 'hours' names its two fields 'regular' and 'special'.
  const label = (name: string) => (hours && /^(regular|special)$/i.test(name) ? `${name.toLowerCase()} hours` : name);
  const named = (field: string) => [...clear, ...replace].some((name) => name.toLowerCase() === field.toLowerCase());
  // What the call carries: 'details' sends `updates`, 'hours' sends the two lists.
  const sent: Record<string, unknown> = hours
    ? { regular: a.regular, special: a.special }
    : (a.updates !== null && typeof a.updates === "object" && !Array.isArray(a.updates) ? a.updates : {});
  // Skip what puts nothing on the wire (stableStringify drops the same values).
  const supplied = Object.keys(sent).filter((key) => stableStringify(sent[key]) !== "null");
  const isReplaced = (key: string) => replace.some((name) => name.toLowerCase() === key.toLowerCase());
  const values: Record<string, unknown> = {};
  for (const key of supplied) if (isReplaced(key)) values[key] = sent[key];
  const alsoUpdated = supplied.filter((key) => !isReplaced(key));

  const sentences: string[] = [];
  if (clear.length) sentences.push(`Erase from the Google Business Profile ${ident(a.placeId)}: ${listed(clear, label)}.`);
  if (replace.length) sentences.push(`Replace the whole value of these fields on the Google Business Profile ${ident(a.placeId)}: ${listed(replace, label)}.`);
  if (alsoUpdated.length) sentences.push(`The same call also updates: ${listed(alsoUpdated, label)}.`);

  const warnings = [WIPE_WARNING];
  if (named("serviceItems")) warnings.push("This is the ENTIRE service list.");
  if (named("categories")) warnings.push("This changes the profile's categories.");

  return {
    summary: sentences.join(" "),
    warning: warnings.join(" "),
    details: { placeId: a.placeId, action: a.action, clear, replace, ...(Object.keys(values).length ? { values } : {}) },
  };
}

const DESCRIBERS: Record<GbpConfirmOperation, (args: Record<string, any>) => OperationDescription> = {
  DELETE_POST: (a) => ({
    summary: `Permanently delete post ${ident(a.postId)} from the Google Business Profile ${ident(a.placeId)}.`,
    warning: "Deleted posts cannot be recovered.",
    details: { placeId: a.placeId, postId: a.postId },
  }),
  DELETE_MEDIA: (a) => ({
    summary: `Permanently delete media item ${ident(a.mediaId)} from the Google Business Profile ${ident(a.placeId)}.`,
    warning: "Deleted media cannot be recovered.",
    details: { placeId: a.placeId, mediaId: a.mediaId },
  }),
  DELETE_REPLY: (a) => ({
    summary: `Delete the owner reply to review ${ident(a.reviewId)} on the Google Business Profile ${ident(a.placeId)}. The reply disappears publicly.`,
    warning: "A deleted reply cannot be recovered; the customer's review itself stays.",
    details: { placeId: a.placeId, reviewId: a.reviewId },
  }),
  DELETE_LINK: (a) => ({
    summary: `Remove action link ${ident(a.linkId)} from the Google Business Profile ${ident(a.placeId)}.`,
    warning: "A removed link must be recreated manually if it is needed again.",
    details: { placeId: a.placeId, linkId: a.linkId },
  }),
  REPLACE_SERVICES: (a) => {
    const services: unknown[] = Array.isArray(a.services) ? a.services : [];
    const names = listed(services, (svc) => ident(svc?.name ?? svc?.service_type_id));
    return {
      summary: `Replace the ENTIRE service list on the Google Business Profile ${ident(a.placeId)} with ${services.length} service(s): ${names}.`,
      warning: "Every existing service not in this list is removed.",
      details: { placeId: a.placeId, services },
    };
  },
  CLOSED_PERMANENTLY: (a) => ({
    summary: `Mark the Google Business Profile ${ident(a.placeId)} as CLOSED_PERMANENTLY on Google.`,
    warning: "Google treats permanent closure as effectively irreversible.",
    details: { placeId: a.placeId, status: "CLOSED_PERMANENTLY", ...(a.openingDate ? { openingDate: a.openingDate } : {}) },
  }),
  SET_ATTRIBUTES: (a) => {
    const attributes: unknown[] = Array.isArray(a.attributes) ? a.attributes : [];
    const rendered = listed(attributes, (attr) => `${ident(attr?.name)}${attributeHint(attr) ? " " + attributeHint(attr) : ""}`);
    return {
      summary: `Set ${attributes.length} attribute(s) on the Google Business Profile ${ident(a.placeId)}: ${rendered}.`,
      warning: "Attributes set through the API cannot currently be removed through the API (known limitation, issue #40); undoing them requires manual edits in Google Business Profile.",
      details: { placeId: a.placeId, attributes },
    };
  },
  CLEAR_OR_REPLACE_FIELDS: describeFieldWipe,
};

export function describeGbpOperation(operation: GbpConfirmOperation, args: Record<string, unknown>): OperationDescription {
  return DESCRIBERS[operation](args);
}

// ── Argument hashing ────────────────────────────────────────────────────────

/**
 * Deterministic JSON: keys sorted, `undefined`/`null`/"" dropped at every depth
 * (the same three values appendFormValue in localfalcon.ts never sends), and a
 * container left empty by that stripping is dropped too, because it would put
 * no fields on the wire either. Array order is preserved. So `openingDate: ""`
 * on the preview call and an omitted openingDate on the confirming call hash
 * identically, as do `callToAction: { url: "" }` and no callToAction.
 */
export function stableStringify(value: unknown): string {
  const normalized = normalize(value);
  return JSON.stringify(normalized === undefined ? null : normalized);
}

function normalize(value: unknown): unknown {
  if (value === undefined || value === null || value === "") return undefined;
  if (Array.isArray(value)) {
    const entries = value.map(normalize).filter((entry) => entry !== undefined);
    return entries.length ? entries : undefined;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = normalize((value as Record<string, unknown>)[key]);
      if (entry !== undefined) out[key] = entry;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return value;
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

/** HTTP and legacy SSE: a connector proxy may sit between us and the client. */
export function isRemoteTransport(transport: Transport | undefined): boolean {
  return transport instanceof StreamableHTTPServerTransport || transport instanceof SSEServerTransport;
}

function transportKind(transport: Transport | undefined): string {
  if (transport instanceof StreamableHTTPServerTransport) return "streamable-http";
  if (transport instanceof SSEServerTransport) return "sse";
  return transport ? transport.constructor?.name ?? "unknown" : "none";
}

function isRequestTimeout(error: unknown): boolean {
  return error instanceof McpError && error.code === ErrorCode.RequestTimeout;
}

function textResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

function log(message: string): void {
  // stderr only: in STDIO mode stdout is the protocol channel.
  console.error(`[gbp-confirm] ${message}`);
}

// ── Confirmation tokens ─────────────────────────────────────────────────────
//
// A token carries its own proof, so any session on the account can redeem it:
//
//   expiry (4 bytes, seconds) | nonce (8) | issuer MAC (8) | arguments MAC (16)
//
// The issuer MAC covers the expiry, nonce and API key; the arguments MAC also
// covers the operation and its arguments. Two MACs let a genuine token sent with
// altered arguments be reported as that, rather than as unrecognised.
//
// Redeemed nonces are remembered for this process only. After a restart, or on
// another instance, a token could be redeemed again before it expires, but only
// by the same account for the identical operation the user approved.

const HEAD_BYTES = 12;
const ISSUER_MAC_BYTES = 8;
const ARGS_MAC_BYTES = 16;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{48}$/; // 36 bytes, base64url
const MAX_REDEEMED = 50_000;

/** nonce → expiry, ms. Shared by every session in the process. */
const redeemed = new Map<string, number>();
let ephemeralKey: Buffer | undefined;

function signingKey(): Buffer {
  // The refresh-token secret under its own HKDF label. Read per call because
  // index.ts loads .env.local after its imports have run.
  const secret = process.env.OAUTH_REFRESH_TOKEN_SECRET?.trim();
  if (secret) return Buffer.from(crypto.hkdfSync("sha256", secret, "lf-mcp", "gbp-confirm v1", 32));
  return (ephemeralKey ??= crypto.randomBytes(32));
}

/** Test hook: forget everything a process restart would. */
export function resetConfirmationTokenState(): void {
  redeemed.clear();
  pending.clear();
  repeatApproved.clear();
  ephemeralKey = undefined;
}

function tokenMac(label: string, head: Buffer, apiKey: string, hash: string, bytes: number): Buffer {
  return crypto.createHmac("sha256", signingKey())
    .update(`${label}|${head.toString("hex")}|${sha256(apiKey)}|${hash}`)
    .digest()
    .subarray(0, bytes);
}

function mintToken(hash: string, apiKey: string, expiresAt: number): string {
  const head = Buffer.alloc(HEAD_BYTES);
  head.writeUInt32BE(Math.ceil(expiresAt / 1000), 0);
  crypto.randomFillSync(head, 4);
  return Buffer.concat([
    head,
    tokenMac("issuer", head, apiKey, "", ISSUER_MAC_BYTES),
    tokenMac("args", head, apiKey, hash, ARGS_MAC_BYTES),
  ]).toString("base64url");
}

/** Redeems a token. Returns why it was refused, or undefined when accepted. Only acceptance uses it up. */
function redeemToken(token: string, hash: string, apiKey: string, current: number): TokenRejection | undefined {
  if (!TOKEN_PATTERN.test(token)) return "unknown";
  const raw = Buffer.from(token, "base64url");
  const head = raw.subarray(0, HEAD_BYTES);
  const issuerMac = raw.subarray(HEAD_BYTES, HEAD_BYTES + ISSUER_MAC_BYTES);
  const argsMac = raw.subarray(HEAD_BYTES + ISSUER_MAC_BYTES);
  if (!crypto.timingSafeEqual(issuerMac, tokenMac("issuer", head, apiKey, "", ISSUER_MAC_BYTES))) return "unknown";
  const expiresAt = head.readUInt32BE(0) * 1000;
  if (expiresAt <= current) return "expired";
  const nonce = head.toString("hex");
  if (redeemed.has(nonce)) return "used";
  if (!crypto.timingSafeEqual(argsMac, tokenMac("args", head, apiKey, hash, ARGS_MAC_BYTES))) return "mismatch";

  for (const [seen, expiry] of redeemed) if (expiry <= current) redeemed.delete(seen);
  while (redeemed.size >= MAX_REDEEMED) redeemed.delete(redeemed.keys().next().value!);
  redeemed.set(nonce, expiresAt);
  return undefined;
}

// ── Previews awaiting an identical repeat call ──────────────────────────────
//
// Held in this process only, and shared by every session in it, because the
// clients this serves open a new session for each call. A restart, or another
// instance, forgets them: the next call is previewed again and nothing is
// changed, which is the safe way to fail.

type RepeatCheck = "previewed" | "too_soon" | "already_approved" | { waitedMs: number };

const MAX_PENDING = 50_000;
/** account + arguments → when it was previewed and when that lapses, ms. */
const pending = new Map<string, { previewedAt: number; expiresAt: number }>();
/** account + arguments → until when "this was just approved" is worth saying, ms. */
const repeatApproved = new Map<string, number>();

function repeatKey(hash: string, apiKey: string): string {
  return sha256(`${sha256(apiKey)}|${hash}`);
}

function remember<V>(store: Map<string, V>, key: string, value: V, current: number, expiryOf: (entry: V) => number): void {
  for (const [seen, entry] of store) if (expiryOf(entry) <= current) store.delete(seen);
  while (store.size >= MAX_PENDING) store.delete(store.keys().next().value!);
  store.set(key, value);
}

/**
 * The request was approved by a token or a dialog: a preview still waiting for
 * an identical repeat must not approve it a second time.
 */
function forgetPendingRepeat(hash: string, apiKey: string): void {
  pending.delete(repeatKey(hash, apiKey));
}

/** One step of the repeat rule for a call that carries no token. Only an accepted repeat uses the preview up. */
function checkRepeat(hash: string, apiKey: string, current: number, ttlMs: number): RepeatCheck {
  const key = repeatKey(hash, apiKey);
  const entry = pending.get(key);
  if (entry && entry.expiresAt > current) {
    const waitedMs = current - entry.previewedAt;
    if (waitedMs >= REPEAT_MIN_GAP_MS) {
      pending.delete(key);
      remember(repeatApproved, key, current + ttlMs, current, (until) => until);
      return { waitedMs };
    }
    // Too soon: the wait and the preview's life start again, so calls that keep
    // arriving faster than the gap are never an approval. Retries spaced wider
    // than the gap are indistinguishable from an answer and are approved.
    entry.previewedAt = current;
    entry.expiresAt = current + ttlMs;
    return "too_soon";
  }
  // A duplicate or a retry of a call that was just approved: say so, as the
  // token path does for a used token. It is previewed afresh all the same.
  const approvedUntil = repeatApproved.get(key);
  const alreadyApproved = approvedUntil !== undefined && approvedUntil > current;
  if (approvedUntil !== undefined) repeatApproved.delete(key);
  remember(pending, key, { previewedAt: current, expiresAt: current + ttlMs }, current, (waiting) => waiting.expiresAt);
  return alreadyApproved ? "already_approved" : "previewed";
}

// ── Gate ────────────────────────────────────────────────────────────────────

export function createGbpConfirmationGate(gateServer: GateServer, options: GateOptions = {}) {
  const now = options.now ?? Date.now;
  const tokenTtlMs = options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;

  function resolveElicitTimeout(): number {
    if (options.elicitTimeoutMs !== undefined) return options.elicitTimeoutMs;
    const raw = Number(process.env.GBP_CONFIRM_TIMEOUT_MS);
    if (Number.isFinite(raw) && raw > 0) return raw;
    return isRemoteTransport(gateServer.server.transport) ? DEFAULT_REMOTE_ELICIT_TIMEOUT_MS : DEFAULT_LOCAL_ELICIT_TIMEOUT_MS;
  }

  function clientSupportsFormElicitation(): boolean {
    // Mirrors the SDK's own guard in Server.elicitInput, so we never call into
    // a path that would throw "Client does not support form elicitation".
    return Boolean(gateServer.server.getClientCapabilities()?.elicitation?.form);
  }

  function cancelled(): GateOutcome {
    return { approved: false, result: textResult(CANCELLED_TEXT) };
  }

  function preview(
    req: GateRequest,
    description: OperationDescription,
    token: string,
    rejected?: TokenRejection,
    fallback?: { reason: PromptFallback; timeoutMs: number },
  ): GateOutcome {
    const payload: Record<string, unknown> = {
      confirmation_required: true,
      changed: false,
      tool: req.tool,
      operation: req.operation,
      summary: description.summary,
      warning: description.warning,
      details: description.details,
      confirmationToken: token,
      expires_in_seconds: Math.round(tokenTtlMs / 1000),
      instructions: PREVIEW_INSTRUCTIONS,
    };
    if (rejected) {
      payload.previous_token = rejected;
      payload.note = `The supplied confirmationToken was ${REJECTION_NOTE[rejected]}`;
    }
    if (fallback) {
      payload.approval_prompt = fallback.reason;
      payload.approval_prompt_note = fallback.reason === "timed_out"
        ? `The client advertised an approval dialog but did not answer it within ${Math.round(fallback.timeoutMs / 1000)} s, so nothing was changed. Confirm with the user in the conversation instead, then call again with the confirmationToken.`
        : "The client advertised an approval dialog but it failed, so nothing was changed. Confirm with the user in the conversation instead, then call again with the confirmationToken.";
    }
    return { approved: false, result: textResult(JSON.stringify(payload, null, 2)) };
  }

  /** The preview for a client that confirms by repeating the call: no token to send back. */
  function repeatPreview(req: GateRequest, description: OperationDescription, note?: string): GateOutcome {
    const payload: Record<string, unknown> = {
      confirmation_required: true,
      changed: false,
      tool: req.tool,
      operation: req.operation,
      summary: description.summary,
      warning: description.warning,
      details: description.details,
      confirm_by: "repeat_call",
      expires_in_seconds: Math.round(tokenTtlMs / 1000),
      instructions: REPEAT_INSTRUCTIONS,
    };
    if (note) payload.note = note;
    return { approved: false, result: textResult(JSON.stringify(payload, null, 2)) };
  }

  async function confirm(req: GateRequest): Promise<GateOutcome> {
    const label = `${req.operation} via ${req.tool}`;
    const { confirmationToken: rawToken, ...rest } = req.args;
    const token = typeof rawToken === "string" && rawToken.trim() ? rawToken.trim() : undefined;
    const hash = sha256(stableStringify({ tool: req.tool, operation: req.operation, args: rest }));

    // A supplied token is checked first so a legitimate second call on the
    // token path never waits on a dialog.
    let rejected: TokenRejection | undefined;
    if (token) {
      rejected = redeemToken(token, hash, req.apiKey, now());
      if (!rejected) {
        log(`${label}: confirmationToken accepted`);
        forgetPendingRepeat(hash, req.apiKey);
        return { approved: true, via: "token" };
      }
      log(`${label}: confirmationToken rejected (${rejected})`);
    }

    if (req.signal?.aborted) return cancelled();

    const description = describeGbpOperation(req.operation, rest);
    let fallback: { reason: PromptFallback; timeoutMs: number } | undefined;

    if (clientSupportsFormElicitation()) {
      // A bad token on an elicitation-capable client is simply ignored: the
      // human is asked. A token is minted on this path only if the dialog
      // itself goes unanswered or fails.
      const timeoutMs = resolveElicitTimeout();
      const started = now();
      log(`${label}: approval dialog sent over ${transportKind(gateServer.server.transport)} transport; waiting up to ${timeoutMs} ms`);
      try {
        const result = await gateServer.server.elicitInput(
          {
            mode: "form",
            message: `${description.summary}\n\n${description.warning}\n\nApprove this change to your Google Business Profile?`,
            requestedSchema: {
              type: "object",
              properties: {
                confirm: {
                  type: "boolean",
                  title: "Yes, apply this change",
                  description: "Leave unticked, or cancel, to keep everything unchanged.",
                  default: false,
                },
              },
              required: ["confirm"],
            },
          },
          { timeout: timeoutMs, signal: req.signal },
        );
        const approved = result.action === "accept" && result.content?.confirm === true;
        log(`${label}: dialog answered "${result.action}"${result.action === "accept" ? ` confirm=${String(result.content?.confirm)}` : ""} after ${now() - started} ms; ${approved ? "approved" : "cancelled"}`);
        if (approved) forgetPendingRepeat(hash, req.apiKey);
        return approved ? { approved: true, via: "dialog" } : cancelled();
      } catch (error) {
        if (req.signal?.aborted) {
          log(`${label}: tool call cancelled by the client while the dialog was open`);
          return cancelled();
        }
        fallback = { reason: isRequestTimeout(error) ? "timed_out" : "failed", timeoutMs };
        log(fallback.reason === "timed_out"
          ? `${label}: dialog unanswered after ${now() - started} ms; falling back to a confirmation token`
          : `${label}: dialog failed (${error instanceof Error ? error.message : String(error)}); falling back to a confirmation token`);
      }
    }

    // The repeat rule serves only a call that carries no token: one that sent a
    // token, even a refused one, can use tokens and stays on that path. So does
    // a client whose dialog went unanswered: it negotiated the dialog, which the
    // clients this rule is for do not.
    if (options.repeatConfirms && !token && !fallback) {
      const check = checkRepeat(hash, req.apiKey, now(), tokenTtlMs);
      if (typeof check === "object") {
        log(`${label}: confirmed by an identical repeat call after ${check.waitedMs} ms`);
        return { approved: true, via: "repeat" };
      }
      log(check === "too_soon"
        ? `${label}: identical call repeated within ${REPEAT_MIN_GAP_MS} ms; previewed again`
        : check === "already_approved"
          ? `${label}: identical call after an approved one; previewed again`
          : `${label}: preview issued; an identical repeat call confirms`);
      return repeatPreview(req, description,
        check === "too_soon" ? REPEAT_TOO_SOON_NOTE : check === "already_approved" ? REPEAT_ALREADY_APPROVED_NOTE : undefined);
    }

    log(`${label}: preview issued with a confirmation token`);
    return preview(req, description, mintToken(hash, req.apiKey, now() + tokenTtlMs), rejected, fallback);
  }

  return { confirm };
}

export type GbpConfirmationGate = ReturnType<typeof createGbpConfirmationGate>;
