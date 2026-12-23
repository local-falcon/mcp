import { runWithRequestSource, SOURCE_TIER } from "../../../requestSource.js";
import type { Io } from "./commands.js";
import { CliError, EXIT, readFailure } from "./errors.js";
import { notingReplies, type ReplyNotes } from "./replies.js";

const SOURCE = { value: "cli", tier: SOURCE_TIER.platform };
const KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// The shared client logs to console.error. It stays replaced while any call is running,
// because calls can overlap.
let running = 0;
let consoleError: typeof console.error;

async function send<T>(fn: () => Promise<T>): Promise<T> {
  if (running++ === 0) {
    consoleError = console.error;
    console.error = () => {};
  }
  try {
    const result = await runWithRequestSource(SOURCE, fn);
    rejectUnsuccessful(result);
    return result;
  } finally {
    if (--running === 0) console.error = consoleError;
  }
}

/** A reply can arrive with a success status and still say it failed. The shared client has already thrown for any other status. */
function rejectUnsuccessful(result: unknown): void {
  const reply = result as
    | { success?: unknown; code?: unknown; code_desc?: unknown; message?: unknown; data?: { campaign_key?: unknown } }
    | null
    | undefined;
  if (reply?.success !== false) return;
  const code = typeof reply.code === "number" && reply.code >= 400 && reply.code < 500 ? reply.code : 200;
  const serverMessage = typeof reply.message === "string" && reply.message.trim() ? reply.message.trim() : undefined;
  const campaignKey = typeof reply.data?.campaign_key === "string" ? reply.data.campaign_key : undefined;
  throw Object.assign(new Error("success: false"), { status: code, httpStatus: 200, serverMessage, codeDesc: reply.code_desc, campaignKey });
}

// Longer than the shared client takes to give up on a request that is not answered, with its own tries again.
const REPLY_TIMEOUT_MS = 150_000;
const RETRY_WAITS_MS = [1_000, 2_000, 4_000];
const LONGEST_RETRY_AFTER_S = 10;

/** How long to wait after a reply that there were too many requests, or nothing if it was another failure or there have been enough tries. */
function retryWait(error: unknown, tries: number, { retryAfter = "" }: ReplyNotes): number | undefined {
  const { status, httpStatus } = error as { status?: number; httpStatus?: number };
  if ((httpStatus ?? status) !== 429) return undefined;
  const asked = /^\d+$/.test(retryAfter) && Number(retryAfter) <= LONGEST_RETRY_AFTER_S;
  return tries < RETRY_WAITS_MS.length && asked ? Number(retryAfter) * 1_000 : RETRY_WAITS_MS[tries];
}

/**
 * Runs a read, or a write that costs nothing and can be repeated: after "too many requests" it is
 * sent again, up to three times. No try outlasts the time limit. What spends credits or changes a profile goes through callSpending or
 * callChange, which never do that. `unknown` gives the failure for when it may have taken effect.
 */
export async function callApi<T>(io: Pick<Io, "sleep" | "after">, fn: () => Promise<T>, unknown?: (reason: string) => CliError): Promise<T> {
  for (let tries = 0; ; tries++) {
    const notes: ReplyNotes = {};
    try {
      return await within(io, REPLY_TIMEOUT_MS, () => notingReplies(notes, () => send(fn)));
    } catch (error) {
      if (error instanceof CliError) throw error;
      const { message, exit, settled, detail } = readFailure(error);
      if (unknown && !settled) throw unknown(message);
      // Too few credits can have the same status, and waiting does not change that.
      const wait = exit === EXIT.notRun ? undefined : retryWait(error, tries, notes);
      if (wait === undefined) throw new CliError(message, exit, detail);
      await io.sleep(wait);
    }
  }
}

/**
 * Stops waiting for some work after a time. The shared client's own limits end when the headers of a
 * reply arrive, so a reply that then stops would otherwise be waited for without end. The work is not
 * stopped, but nothing it does later is looked at.
 */
export async function within<T>(io: Pick<Io, "after">, ms: number, work: () => Promise<T>): Promise<T> {
  let cancel = () => {};
  const limit = new Promise<never>((_resolve, reject) => {
    cancel = io.after(ms, () => reject(new Error("timed out")));
  });
  try {
    return await Promise.race([work(), limit]);
  } finally {
    cancel();
  }
}

const SPENDING_TIMEOUT_MS = 60_000;

export interface SpendingOptions {
  /** The result must carry a report key to count as accepted, as a scan's does. */
  expectsReportKey?: boolean;
  /** What to know when checking whether the request went through, for the failure that says to check. */
  note?: string;
  /** How long to wait for the whole reply, 60 seconds unless set. */
  timeoutMs?: number;
}

/**
 * The shared client answers some timeouts with a success result that has no report key and
 * a note attached. Nothing confirms that such a request arrived.
 */
function unconfirmed(result: unknown, { expectsReportKey }: SpendingOptions): boolean {
  const reply = result as { report_key?: unknown; data?: { report_key?: unknown }; _mcp_note?: unknown } | null | undefined;
  if (reply?.report_key || reply?.data?.report_key) return false;
  return expectsReportKey === true || reply?._mcp_note !== undefined;
}

export const UNCONFIRMED = "Local Falcon did not confirm the request.";

// Advice to send a request again, which must not follow a warning against doing so.
const ADVISES_RETRY = /\bagain\b|\bre-?(try|run|send|submit)|\btry\b.*\blater\b/i;

/**
 * The failure for a request that may have used credits without an answer to show for it.
 * The warning comes first and the reason last, so nothing after the reason reads as part of it.
 */
export function outcomeUnknown(
  what: string,
  checkCommand: string,
  { note = "", reason = "", detail }: { note?: string; reason?: string; detail?: object } = {},
): CliError {
  const warning = `${what} may have gone through and used credits. Do not run it again. Check first with "${checkCommand}".` + (note && ` ${note}`);
  return new CliError(withReason(warning, reason), EXIT.outcomeUnknown, detail);
}

/** A warning against sending something again, and then the reason for it, unless that says the opposite. */
export const withReason = (warning: string, reason = ""): string => (!reason || ADVISES_RETRY.test(reason) ? warning : `${warning} ${reason}`);

/**
 * Runs a request that changes something. Unless it was refused or never sent, a failure is the one
 * that `unknown` gives. `unclear` picks out refusals that do not settle it either.
 */
export async function callChange<T>(
  io: Pick<Io, "after">,
  timeoutMs: number,
  fn: () => Promise<T>,
  unknown: (reason: string, detail?: object) => CliError,
  unclear: (error: unknown) => boolean = () => false,
): Promise<T> {
  try {
    return await within(io, timeoutMs, () => send(fn));
  } catch (error) {
    if (error instanceof CliError) throw error;
    const { message, exit, settled, unexplained, apiText, detail } = readFailure(error);
    if (unexplained) throw unknown(UNCONFIRMED, detail);
    if (settled && !unclear(error)) throw new CliError(message, exit, detail);
    throw unknown(apiText === undefined ? message : `Local Falcon said: ${apiText}`, detail);
  }
}

/**
 * Runs a request that can spend credits. `fn` must send it once. Unless the request was
 * refused or never sent, a failure means it may have gone through.
 */
export async function callSpending<T>(
  io: Pick<Io, "after">,
  what: string,
  checkCommand: string,
  fn: () => Promise<T>,
  options: SpendingOptions = {},
): Promise<T> {
  const unknown = (reason: string, detail?: object) => outcomeUnknown(what, checkCommand, { note: options.note, reason, detail });

  const result = await callChange(io, options.timeoutMs ?? SPENDING_TIMEOUT_MS, fn, unknown);
  if (unconfirmed(result, options)) throw unknown(UNCONFIRMED);
  return result;
}

/** A key goes into a request path, so anything but a plain key is refused before sending. */
export function requireKey(value: string, label: string): string {
  if (!KEY_PATTERN.test(value)) {
    throw new CliError(`Not a valid ${label}. Use up to 64 letters, numbers, "-" or "_".`, EXIT.usage);
  }
  return value;
}
