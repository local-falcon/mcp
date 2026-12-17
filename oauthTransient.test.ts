import { describe, expect, test } from "bun:test";
import { isTransientError } from "./oauth/provider";
import { parseApiError, unreadableReplyError } from "./localfalcon";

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

  test("a refused key is not temporary", () => {
    for (const status of [400, 401, 403]) {
      expect(isTransientError(parseApiError(status, { message: "You must provide a valid API key." }))).toBe(false);
      expect(isTransientError(unreadableReplyError(status))).toBe(false);
    }
    expect(isTransientError("not an error")).toBe(false);
  });
});
