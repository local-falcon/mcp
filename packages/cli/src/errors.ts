/** What the exit code tells a script or an agent. */
export const EXIT = {
  ok: 0,
  apiFailure: 1,
  usage: 2,
  signIn: 3,
  notRun: 4,
  outcomeUnknown: 5,
  partlyDone: 6,
  stillProcessing: 7,
} as const;

/** The same in words, for the help. */
export const EXIT_HELP: Record<(typeof EXIT)[keyof typeof EXIT], string> = {
  0: "It worked",
  1: "It failed: Local Falcon refused the request or could not be reached",
  2: "The command is not written correctly",
  3: "Not signed in, or the API key was not accepted",
  4: "Nothing was sent, or there are not enough credits. The message says which",
  5: "It may have gone through. Check before running it again",
  6: "Partly done, or done and the result could not be written. Read the message",
  7: "Still processing. Wait for it, and do not run it again",
};

/** A failure with a message for the user and the exit code it ends with. */
export class CliError extends Error {
  constructor(message: string, readonly exit: number, readonly detail?: object) {
    super(message);
    this.name = "CliError";
  }
}

/** For a failure that comes after a request that used credits. */
export const wentThrough = (what: string) => `${what} went through. Do not run it again.`;

export interface Failure {
  message: string;
  exit: number;
  /** The API refused the request, or it was never sent. Otherwise it may have taken effect. */
  settled: boolean;
  /** The reply had a success status and said it failed, but not why. A paid request may still have been recorded. */
  unexplained?: boolean;
  /** The API's own words, when it sent any. */
  apiText?: string;
  detail?: { campaign_key: string };
}

const keys = new Set<string>();

/** Registers an API key, so that no failure shows it. */
export function hideKey(key: string): void {
  if (key) keys.add(key);
}

function withoutKeys(text: string): string {
  for (const key of keys) text = text.replaceAll(key, "[key]");
  return text;
}

// Errors that happen before a request leaves the machine.
const NEVER_SENT = new Set(["ENOTFOUND", "ECONNREFUSED", "EAI_AGAIN"]);

const STATUS_MESSAGES: Record<number, string> = {
  401: "The API key was not accepted.",
  403: "Access was denied.",
  404: "Nothing was found for this request.",
  429: "Too many requests. Wait before trying again.",
};

function exitFor(status: number, serverMessage: string): number {
  if (status === 401) return EXIT.signIn;
  // A refusal for lack of credits arrives with a 4xx code, or as success:false in a 200 reply.
  const aboutCredits = /enough credits|insufficient/i.test(serverMessage) && /credit/i.test(serverMessage);
  if (aboutCredits && (status < 300 || (status >= 400 && status < 500))) return EXIT.notRun;
  return EXIT.apiFailure;
}

/**
 * Reads what the API client threw. The message comes from the status and the API's own
 * wording: the client's error text is written for AI tools.
 */
export function readFailure(error: unknown): Failure {
  const { status, httpStatus, serverMessage, campaignKey, unreadable, code, message } = (error ?? {}) as {
    status?: number;
    httpStatus?: number;
    serverMessage?: string;
    campaignKey?: string;
    unreadable?: boolean;
    code?: string;
    message?: string;
  };

  if (typeof status === "number") {
    if (unreadable) {
      return {
        message: `Local Falcon sent a reply that could not be read (HTTP ${status}).`,
        exit: exitFor(status, ""),
        settled: false,
      };
    }
    const fallback =
      status >= 500 ? `Local Falcon had a problem (HTTP ${status}).`
      : STATUS_MESSAGES[status] ?? (status >= 400 ? `The request was refused (HTTP ${status}).` : "The request was refused.");
    const apiText = serverMessage === undefined ? undefined : withoutKeys(serverMessage);
    // A server error settles nothing, whatever code its body carries.
    const serverError = (httpStatus ?? status) >= 500;
    const unexplained = (httpStatus ?? status) < 300 && !apiText;
    return {
      message: apiText ?? fallback,
      exit: exitFor(status, apiText ?? ""),
      // A 2xx status here is a reply that says success:false.
      settled: !serverError && (status < 300 || (status >= 400 && status < 500)),
      apiText,
      ...(unexplained && { unexplained }),
      detail: campaignKey ? { campaign_key: withoutKeys(campaignKey) } : undefined,
    };
  }

  const exit = EXIT.apiFailure;
  if (code && NEVER_SENT.has(code)) {
    return { message: `Could not connect to Local Falcon (${code}).`, exit, settled: true };
  }
  if (/timed out/i.test(message ?? "")) {
    return { message: "The request to Local Falcon timed out.", exit, settled: false };
  }
  return { message: `The request to Local Falcon failed${code ? ` (${code})` : ""}.`, exit, settled: false };
}
