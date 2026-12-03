import { AsyncLocalStorage } from "node:async_hooks";
import { v7 as uuidv7 } from "uuid";

// Two stores, both separate from requestSource.ts:
//
// - The trace: one per HTTP request, plus a parent while a tool call (or an
//   auth check) runs, so API calls underneath know what caused them.
// - The API call scope: per Local Falcon API call. The rate limiter's wait and
//   the retry attempt travel here, so concurrent calls never share them.

export interface TraceParent {
  kind: "tool_call" | "event";
  id: string;
}

export interface TraceContext {
  traceId: string;
  parent?: TraceParent;
  sessionId?: string;
  keyFp?: string;
  keyInUrl?: boolean;
  ip?: string;
  userAgent?: string;
  headers?: Record<string, string | string[] | undefined>;
}

const traceStore = new AsyncLocalStorage<TraceContext>();

/** Runs fn with a new trace id (and request facts, if given). */
export function runWithTrace<T>(fn: () => T, init: Omit<TraceContext, "traceId"> = {}): T {
  return traceStore.run({ ...init, traceId: uuidv7() }, fn);
}

export function currentTrace(): TraceContext | undefined {
  return traceStore.getStore();
}

/** Runs fn with a parent (the tool call or event that caused what happens inside). */
export function withParent<T>(parent: TraceParent, fn: () => T, sessionId?: string): T {
  const current = traceStore.getStore();
  return traceStore.run(
    { ...(current ?? { traceId: uuidv7() }), parent, sessionId: sessionId ?? current?.sessionId },
    fn,
  );
}

/** One rate-limiter wait, taken by the first fetch of the API function that waited. */
interface QueueCell {
  waitMs: number;
  taken: boolean;
}

export interface ApiCallScope {
  queue?: QueueCell;
  attempt?: number;
}

const apiScope = new AsyncLocalStorage<ApiCallScope>();

export function currentApiScope(): ApiCallScope | undefined {
  return apiScope.getStore();
}

/**
 * Notes the rate limiter's wait for the rest of the calling API function.
 *
 * Must be called synchronously from that function: it uses enterWith, which
 * scopes the value to the caller's own async context. On Node the value can
 * also surface in that function's caller after it returns, so the wait sits
 * in a one-shot cell: the first fetch takes it (retries and later calls don't
 * re-report it). A no-op unless recording is on.
 */
export function noteQueueWait(ms: number | void, enabled: boolean): void {
  if (!enabled || typeof ms !== "number") return;
  apiScope.enterWith({ queue: { waitMs: ms, taken: false } });
}

/** The current API function's rate-limiter wait, once. */
export function takeQueueWait(): number | undefined {
  const cell = apiScope.getStore()?.queue;
  if (!cell || cell.taken) return undefined;
  cell.taken = true;
  return cell.waitMs;
}

/** Runs one retry attempt with its own attempt number (run(), so it never leaks). */
export function withAttempt<T>(attempt: number, fn: () => T, enabled: boolean): T {
  if (!enabled) return fn();
  return apiScope.run({ queue: apiScope.getStore()?.queue, attempt }, fn);
}
