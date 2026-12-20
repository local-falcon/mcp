import { describe, expect, mock, test } from "bun:test";

// External I/O is replaced at the HTTP boundary. No test can reach the real API.
// A success status whose body is not JSON, as when something behind the API fails.
const OUTAGE_BODY = "Service temporarily unavailable";
mock.module("node-fetch", () => ({
  default: async () => ({
    ok: true,
    status: 200,
    json: async () => JSON.parse(OUTAGE_BODY),
    text: async () => OUTAGE_BODY,
  }),
}));
const { isTransientError } = await import("./oauth/provider");
const { fetchLocalFalconAccountInfo, parseApiError, unreadableReplyError } = await import("./localfalcon");

// A temporary API problem must never read as a refused key: OAuth answers 503
// (retry) for the first and invalid_grant (sign in again) for the second.
describe("isTransientError", () => {
  test("an API outage is temporary, whatever the message says", () => {
    for (const status of [500, 502, 503, 504, 429]) {
      expect(isTransientError(unreadableReplyError(status))).toBe(true);
      expect(isTransientError(Object.assign(new Error("reworded"), { status }))).toBe(true);
    }
    expect(isTransientError(parseApiError(500, ""))).toBe(true);
    expect(isTransientError(parseApiError(503, { message: "Down" }))).toBe(true);
  });

  test("network failures are temporary", () => {
    expect(isTransientError(new Error("fetch failed"))).toBe(true);
    expect(isTransientError(Object.assign(new Error("stopped"), { name: "AbortError" }))).toBe(true);
  });

  // Read as a refused key, an unreadable success reply signs people out.
  test("a reply that could not be read, with no HTTP error, is temporary", () => {
    for (const status of [200, 202, 302, 0]) {
      expect(isTransientError(unreadableReplyError(status))).toBe(true);
    }
  });

  test("the account check reads an unreadable success reply as temporary", async () => {
    const error = await fetchLocalFalconAccountInfo("test-only", "subscription").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(isTransientError(error)).toBe(true);
  });

  test("a refused key is not temporary", () => {
    for (const status of [400, 401, 403]) {
      expect(isTransientError(parseApiError(status, { message: "You must provide a valid API key." }))).toBe(false);
      expect(isTransientError(unreadableReplyError(status))).toBe(false);
    }
    expect(isTransientError("not an error")).toBe(false);
  });
});
