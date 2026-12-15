import { v7 as uuidv7 } from "uuid";
import { recorder } from "./recorder.js";
import { API_HOSTNAME } from "../apiHost.js";
import { bearerToken, fingerprint } from "./fingerprint.js";
import { currentApiScope, currentTrace, takeQueueWait, withParent, type TraceContext } from "./trace.js";

// The hooks the MCP calls. Each one returns to the MCP's own behavior
// unchanged when recording is off, and never throws into the MCP when on.

/** Marks callbacks wrapped by withRecording, so a test can prove every tool is recorded. */
export const RECORDED_TOOL = Symbol.for("mcp-analytics.recordedTool");

function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // Recording must never affect the MCP.
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The first string value of any of these JSON keys in the result text. */
function keyIn(text: string, names: string[]): string | undefined {
  for (const name of names) {
    const match = new RegExp(`"${name}"\\s*:\\s*"([^"]{1,200})"`).exec(text);
    if (match) return match[1];
  }
  return undefined;
}

/**
 * Keys that let the nightly job join Local Falcon's credit records:
 * the scan's report_key, and the campaign key for campaign runs, creates and
 * reactivations. Other tools record neither.
 */
export function creditKeys(name: string, args: any, result: any): { scanKey?: string; campaignKey?: string } {
  switch (name) {
    case "runLocalFalconScan":
      // Present on a completed scan and on the 202 "still processing" response; absent on the timeout fallback.
      return { scanKey: result ? keyIn(resultText(result), ["report_key"]) : undefined };
    case "runLocalFalconCampaign":
    case "reactivateLocalFalconCampaign":
      return { campaignKey: typeof args?.campaignKey === "string" ? args.campaignKey : undefined };
    case "createLocalFalconCampaign":
      return { campaignKey: result ? keyIn(resultText(result), ["campaign_key", "report_key", "key"]) : undefined };
    default:
      return {};
  }
}

function resultText(result: any): string {
  const content = result?.content;
  if (!Array.isArray(content)) return "";
  return content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n");
}

// ── tools ─────────────────────────────────────────────────────────────────

/**
 * Wraps a tool callback so each call becomes one tool_calls row: arguments,
 * result, outcome, timing, and the scan or campaign key a credit-spending call
 * produced. The result handed back to the SDK is the handler's own object.
 */
export function withRecording<H extends (...args: any[]) => any>(
  name: string,
  _annotations: unknown,
  _profile: string,
  handler: H,
): H {
  // Recording off: the handler is called exactly as it would be unwrapped.
  const wrapped = function (this: unknown, ...cbArgs: any[]) {
    if (!recorder.active) return handler.apply(this, cbArgs);
    return recordCall.call(this, cbArgs);
  };
  const recordCall = async function (this: unknown, cbArgs: any[]) {
    const extra = cbArgs[cbArgs.length - 1];
    const args = cbArgs.length > 1 ? cbArgs[0] : undefined;
    const id = uuidv7();
    const startedAt = new Date();
    const t0 = performance.now();
    const sessionId: string = extra?.sessionId ?? currentTrace()?.sessionId ?? "unknown";
    const finish = (outcome: "ok" | "tool_error" | "exception", result: any, error?: string) =>
      safely(() => {
        const { scanKey, campaignKey } = creditKeys(name, args, result);
        recorder.toolCall({
          id, startedAt, sessionId, tool: name, args, response: result, outcome,
          error: error ?? (outcome === "tool_error" ? resultText(result).slice(0, 2_000) : undefined),
          durationMs: performance.now() - t0, scanKey, campaignKey,
        });
      });
    let result: any;
    try {
      result = await withParent({ kind: "tool_call", id }, () => handler.apply(this, cbArgs), sessionId);
    } catch (error) {
      finish("exception", undefined, errorText(error));
      throw error;
    }
    finish(result?.isError ? "tool_error" : "ok", result);
    return result;
  };
  (wrapped as any)[RECORDED_TOOL] = true;
  return wrapped as unknown as H;
}

/** Records each GBP approval decision (approved and by which route, preview, or cancelled). */
export function recordGbpGate<G extends { confirm: (req: any) => Promise<any> }>(gate: G, sessionId: () => string | undefined): G {
  const confirm = gate.confirm;
  return {
    ...gate,
    confirm: async (req: any) => {
      if (!recorder.active) return confirm(req);
      const t0 = performance.now();
      const outcome = await confirm(req);
      safely(() =>
        recorder.event("gbp_confirm", sessionId(), {
          tool: req?.tool,
          operation: req?.operation,
          approved: !!outcome?.approved,
          ...(outcome?.approved && outcome.via ? { via: outcome.via } : {}),
          tokenSupplied: typeof req?.args?.confirmationToken === "string",
          ms: Math.round(performance.now() - t0),
        }),
      );
      return outcome;
    },
  };
}

// ── transport: every JSON-RPC message except tools/call ───────────────────

const EVENT_FOR_METHOD: Record<string, "initialize" | "tools_list"> = {
  initialize: "initialize",
  "tools/list": "tools_list",
};

/**
 * Records JSON-RPC traffic on a transport (tools/call is recorded by
 * withRecording instead). Patches onmessage and send in place before
 * server.connect(); the SDK chains an existing onmessage, calling ours first.
 */
export function recordTransport(transport: any): void {
  if (!recorder.active || !transport) return;
  safely(() => {
    const previous = transport.onmessage;
    transport.onmessage = (message: any, extra: any) => {
      safely(() => inbound(transport, message));
      previous?.(message, extra);
    };
    const send = transport.send;
    if (typeof send === "function") {
      transport.send = function (this: unknown, message: any, options: any) {
        safely(() => outbound(transport, message));
        return send.call(transport, message, options);
      };
    }
  });
}

function inbound(transport: any, message: any): void {
  if (!recorder.active || !message || typeof message !== "object") return;
  const method: string | undefined = message.method;
  if (!method || method === "tools/call") return;
  const sessionId = transport.sessionId ?? currentTrace()?.sessionId;
  const kind = EVENT_FOR_METHOD[method] ?? "rpc";
  const trace = currentTrace();
  // The initialize request carries clientInfo; record it here as well as in
  // oninitialized, which waits for the client's notifications/initialized.
  if (kind === "initialize" && sessionId) recorder.sessionInitialized(sessionId, message.params?.clientInfo, undefined);
  recorder.event(kind, sessionId, {
    direction: "in",
    method,
    id: message.id,
    params: message.params,
    ...(kind === "initialize" && trace?.headers ? { headers: redacted(trace) } : {}),
  });
}

function outbound(transport: any, message: any): void {
  if (!recorder.active || !message || typeof message !== "object") return;
  // Server → client requests and notifications (elicitation, progress…) and error responses.
  if (message.method) {
    recorder.event("rpc", transport.sessionId, { direction: "out", method: message.method, id: message.id, params: message.params });
  } else if (message.error) {
    recorder.event("rpc", transport.sessionId, { direction: "out", id: message.id, error: message.error });
  }
}

function redacted(trace: TraceContext): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(trace.headers ?? {})) {
    if (value === undefined) continue;
    const v = Array.isArray(value) ? value.join(", ") : value;
    out[name] = /authorization|cookie|api[-_]?key|token|secret/i.test(name) ? `fp:${fingerprint(bearerToken(v) ?? v) ?? ""}` : v;
  }
  return out;
}

// ── HTTP requests ─────────────────────────────────────────────────────────

/**
 * Request facts for the trace, and a 'finish' listener that counts status
 * codes and records 404 (session not found) and 429 (rate limited) events.
 * Called only while recording is on. Never reads or stores the raw key.
 */
export function requestTrace(req: any, res: any): Omit<TraceContext, "traceId"> {
  const headerSession = req.headers?.["mcp-session-id"];
  const sessionId = typeof headerSession === "string" ? headerSession : typeof req.query?.sessionId === "string" ? req.query.sessionId : undefined;
  const path: string = req.path;
  const method: string = req.method;
  const rpc = typeof req.body?.method === "string" ? req.body.method : undefined;
  safely(() =>
    res.on("finish", () =>
      safely(() => {
        const status: number = res.statusCode;
        recorder.countStatus(status);
        if (status === 404 && sessionId) recorder.event("not_found", sessionId, { method, path, rpc });
        else if (status === 429) recorder.event("rate_limited", sessionId, { method, path, rpc, ip: req.ip });
      }),
    ),
  );
  return {
    sessionId,
    keyFp: fingerprint(bearerToken(req.headers?.authorization)),
    keyInUrl: /[?&]local_falcon_api_key=/.test(req.originalUrl ?? req.url ?? ""),
    ip: req.ip,
    userAgent: req.headers?.["user-agent"],
    headers: req.headers,
  };
}

// ── OAuth routes ──────────────────────────────────────────────────────────

/**
 * Express middleware placed in front of an OAuth route: records one `oauth`
 * event per request. Codes, refresh tokens, verifiers, client secrets and the
 * tokens issued are fingerprinted; none is stored.
 */
export function recordOAuthRoute(step: string) {
  return (req: any, res: any, next: () => void): void => {
    if (!recorder.active) return next();
    safely(() => {
      const t0 = performance.now();
      const input = { ...(req.query ?? {}), ...(req.body && typeof req.body === "object" ? req.body : {}) };
      let issued: { access?: string; refresh?: string; error?: string } = {};
      const json = res.json;
      res.json = function (this: unknown, body: any) {
        safely(() => {
          issued = {
            access: fingerprint(body?.access_token),
            refresh: fingerprint(body?.refresh_token),
            error: typeof body?.error === "string" ? body.error : undefined,
          };
        });
        return json.call(this, body);
      };
      res.on("finish", () =>
        safely(() => {
          let redirectHost: string | undefined;
          try {
            redirectHost = input.redirect_uri ? new URL(String(input.redirect_uri)).host : undefined;
          } catch {}
          recorder.event("oauth", currentTrace()?.sessionId, {
            step,
            status: res.statusCode,
            ms: Math.round(performance.now() - t0),
            grantType: input.grant_type,
            clientId: input.client_id,
            redirectHost,
            scope: input.scope,
            resource: input.resource,
            error: issued.error ?? input.error,
            codeFp: fingerprint(input.code),
            refreshTokenFp: fingerprint(input.refresh_token),
            revokedTokenFp: fingerprint(input.token),
            codeVerifierFp: fingerprint(input.code_verifier),
            clientSecretFp: fingerprint(input.client_secret),
            issuedKeyFp: issued.access,
            issuedRefreshFp: issued.refresh,
          });
          if (issued.access) recorder.apiKeySeen(issued.access);
        }),
      );
    });
    next();
  };
}

// ── Local Falcon API calls ────────────────────────────────────────────────

interface PendingApiCall {
  id: string;
  at: Date;
  t0: number;
  toolCallId?: string;
  sessionId?: string;
  method: string;
  path: string;
  queueWaitMs?: number;
  attempt: number;
  keepBodies: boolean;
  requestBody?: string;
  status?: number;
  contentType?: string;
  durationMs?: number;
  done: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const pendingByResponse = new WeakMap<object, PendingApiCall>();

/** How long to wait for safeParseJson to read a response body before recording the call without it. */
const BODY_WAIT_MS = 30_000;

function pathOf(url: URL): string {
  return url.host === API_HOSTNAME ? url.pathname : url.host + url.pathname;
}

function snapshotRequest(url: URL, body: unknown): string | undefined {
  const query: Record<string, string> = {};
  url.searchParams.forEach((v, k) => (query[k] = v));
  let fields: unknown;
  if (body instanceof FormData) {
    const form: Record<string, unknown> = {};
    body.forEach((v, k) => {
      form[k] = typeof v === "string" ? v : { file: (v as File).name, type: (v as File).type, bytes: (v as File).size };
    });
    fields = form;
  } else if (body instanceof URLSearchParams) {
    const form: Record<string, string> = {};
    body.forEach((v, k) => (form[k] = v));
    fields = form;
  } else if (typeof body === "string") {
    try {
      fields = JSON.parse(body);
    } catch {
      fields = body;
    }
  }
  return JSON.stringify(fields === undefined ? { query } : { query, body: fields });
}

/**
 * Called by fetchWithTimeout before fetch(). Captures method, path, the
 * rate-limiter wait and retry attempt of this call, and the request fields.
 * Headers (and so the Authorization key) are never read.
 */
export function startApiCall(target: string, options: any): PendingApiCall | undefined {
  if (!recorder.active) return undefined;
  try {
    const url = new URL(target);
    const trace = currentTrace();
    const scope = currentApiScope();
    const keepBodies = recorder.sampleBodies();
    return {
      id: uuidv7(),
      at: new Date(),
      t0: performance.now(),
      toolCallId: trace?.parent?.kind === "tool_call" ? trace.parent.id : undefined,
      sessionId: trace?.sessionId,
      method: String(options?.method ?? "GET").toUpperCase(),
      path: pathOf(url),
      queueWaitMs: takeQueueWait(),
      attempt: scope?.attempt ?? 1,
      keepBodies,
      requestBody: keepBodies ? snapshotRequest(url, options?.body) : undefined,
      done: false,
    };
  } catch {
    return undefined;
  }
}

function finishApiCall(call: PendingApiCall, extra: { responseBody?: string; error?: string; errorCode?: string } = {}): void {
  if (call.done) return;
  call.done = true;
  if (call.timer) clearTimeout(call.timer);
  recorder.apiCall({
    id: call.id,
    at: call.at,
    toolCallId: call.toolCallId,
    sessionId: call.sessionId,
    method: call.method,
    path: call.path,
    status: call.status,
    error: extra.error,
    errorCode: extra.errorCode,
    durationMs: call.durationMs ?? performance.now() - call.t0,
    queueWaitMs: call.queueWaitMs,
    attempt: call.attempt,
    requestBody: call.requestBody,
    responseBody: extra.responseBody,
    responseContentType: call.contentType,
  });
}

/** Called by fetchWithTimeout when headers arrive. Does not touch the body. */
export function endApiCall(call: PendingApiCall | undefined, response: Response): void {
  if (!call) return;
  safely(() => {
    call.status = response.status;
    call.durationMs = performance.now() - call.t0;
    call.contentType = response.headers?.get?.("content-type") ?? undefined;
    // A 4xx/5xx is waited on even when its body isn't sampled: the error code
    // LF.api puts in it is kept (the body itself only when sampled).
    if (!call.keepBodies && !isErrorStatus(call.status)) return finishApiCall(call);
    pendingByResponse.set(response, call);
    // Error paths read the body with res.text() (or res.json()) instead of
    // safeParseJson. Observe those reads too: nothing is read here, the MCP
    // still reads the body when and as it did, and gets the same value back.
    observeRead(response, "text", (raw) => attachResponseBody(response, raw));
    observeRead(response, "json", (parsed) => attachResponseBody(response, JSON.stringify(parsed)));
    call.timer = setTimeout(() => safely(() => finishApiCall(call)), BODY_WAIT_MS);
    call.timer.unref?.();
  });
}

function observeRead(response: any, method: "text" | "json", seen: (value: any) => void): void {
  const original = response?.[method];
  if (typeof original !== "function") return;
  response[method] = function (this: unknown, ...args: unknown[]) {
    const result = original.apply(response, args);
    if (result && typeof result.then === "function") {
      result.then((value: unknown) => safely(() => seen(value)), () => {});
    }
    return result;
  };
}

/** Called by fetchWithTimeout when fetch throws (timeout, network error). */
export function failApiCall(call: PendingApiCall | undefined, error: unknown, timeoutMs?: number): void {
  if (!call) return;
  safely(() => {
    const aborted = (error as Error)?.name === "AbortError";
    finishApiCall(call, { error: aborted ? `Request timed out after ${timeoutMs}ms` : errorText(error) });
  });
}

/** Called by safeParseJson after it has read the body text, exactly as before. */
export function attachResponseBody(response: unknown, raw: string): void {
  if (!recorder.active || !response || typeof response !== "object") return;
  safely(() => {
    const call = pendingByResponse.get(response);
    if (!call) return;
    pendingByResponse.delete(response);
    finishApiCall(call, {
      responseBody: call.keepBodies ? raw : undefined,
      errorCode: isErrorStatus(call.status) ? apiErrorCode(raw) : undefined,
    });
  });
}

function isErrorStatus(status: number | undefined): boolean {
  return typeof status === "number" && status >= 400;
}

/**
 * LF.api's code_desc from an error body, with its gbp_link_status when present
 * ("GBP_NOT_LINKED:no_permission"). Undefined for a body that isn't LF.api JSON.
 */
export function apiErrorCode(raw: string): string | undefined {
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const code = typeof body?.code_desc === "string" && body.code_desc.trim() ? body.code_desc.trim() : undefined;
  const reason = typeof body?.gbp_link_status === "string" && body.gbp_link_status.trim() ? body.gbp_link_status.trim() : undefined;
  if (!code) return reason ? `:${reason}` : undefined;
  return reason ? `${code}:${reason}` : code;
}

/**
 * fetch() for the OAuth calls in oauth/oauthClient.ts. Records method, path,
 * status, timing and errors only: those bodies carry codes, tokens and the
 * client secret, so they are never captured.
 */
export async function recordedFetch(url: string, init?: RequestInit): Promise<Response> {
  if (!recorder.active) return fetch(url, init);
  const t0 = performance.now();
  const at = new Date();
  let path = url;
  safely(() => (path = pathOf(new URL(url))));
  const base = { id: uuidv7(), at, sessionId: currentTrace()?.sessionId, method: String(init?.method ?? "GET").toUpperCase(), path, attempt: 1 };
  try {
    const response = await fetch(url, init);
    safely(() => recorder.apiCall({ ...base, status: response.status, durationMs: performance.now() - t0 }));
    return response;
  } catch (error) {
    safely(() => recorder.apiCall({ ...base, error: errorText(error), durationMs: performance.now() - t0 }));
    throw error;
  }
}
