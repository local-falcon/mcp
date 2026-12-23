import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { inspect } from "node:util";

// Creating or resuming a campaign can spend credits. A caller that must not risk
// sending it twice asks for one attempt.
// External I/O is replaced at the HTTP boundary: no test can reach the live API.
const requests: string[] = [];
const redirects: unknown[] = [];
let failure: () => Error = () => new Error("network down");
mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { redirect?: unknown }) => {
    requests.push(String(url));
    redirects.push(init?.redirect);
    throw failure();
  },
}));
const {
  createGbpPost, createLocalFalconCampaign, fetchLocalFalconAccountInfo, parseApiError, reactivateLocalFalconCampaign, replyToGbpReviews,
  resumeLocalFalconCampaign, runLocalFalconCampaign, runLocalFalconScan, searchForLocalFalconBusinessLocation, submitLocalFalconFeedback,
} = await import("./localfalcon");

const params = {
  name: "Test", measurement: "mi" as const, gridSize: "3", radius: "1", frequency: "one-time" as const,
  placeId: "place", keyword: "coffee", startDate: "01/01/2030", startTime: "9:00 AM",
};

// The retry delays are real seconds; nothing here depends on their length.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as typeof setTimeout;
afterAll(() => {
  globalThis.setTimeout = realSetTimeout;
});

afterEach(() => {
  requests.length = 0;
  redirects.length = 0;
  failure = () => new Error("network down");
});

describe("sendOnce", () => {
  test("create makes one request", async () => {
    await expect(createLocalFalconCampaign("test-only", params, { sendOnce: true })).rejects.toThrow("network down");
    expect(requests).toHaveLength(1);
  });

  test("resume makes one request", async () => {
    await expect(
      resumeLocalFalconCampaign("test-only", "abc", undefined, undefined, { sendOnce: true })
    ).rejects.toThrow("network down");
    expect(requests).toHaveLength(1);
  });

  test("without it, a network error is still retried", async () => {
    await expect(resumeLocalFalconCampaign("test-only", "abc")).rejects.toThrow("network down");
    expect(requests).toHaveLength(4);
  });
});

// A 307 or 308 repeats the request at another address, which could charge or publish twice.
describe("a redirect", () => {
  const sentOnce: [string, () => Promise<unknown>][] = [
    ["a scan", () => runLocalFalconScan("test-only", "place", "coffee", "1", "2", "3", "1", "mi", "google")],
    ["a search", () => searchForLocalFalconBusinessLocation("test-only", "cafe", "google")],
    ["a new campaign", () => createLocalFalconCampaign("test-only", params)],
    ["a campaign run", () => runLocalFalconCampaign("test-only", "abc")],
    ["resuming", () => resumeLocalFalconCampaign("test-only", "abc")],
    ["reactivating", () => reactivateLocalFalconCampaign("test-only", "abc")],
    ["feedback", () => submitLocalFalconFeedback("test-only", { type: "bug", message: "x" } as any)],
    ["a post", () => createGbpPost("test-only", "place", { summary: "x" } as any)],
  ];

  test.each(sentOnce)("is not followed for %s, and nothing is sent again", async (_name, send) => {
    failure = () => Object.assign(new Error("uri requested responds with a redirect, redirect mode is set to error"), { type: "no-redirect" });
    await expect(send()).rejects.toThrow(/Check whether the request went through|the result is unknown/);
    expect(redirects).toEqual(["error"]);
  });

  test("is still followed for reads and for edits that can be repeated", async () => {
    await expect(fetchLocalFalconAccountInfo("test-only")).rejects.toThrow();
    await expect(replyToGbpReviews("test-only", { placeId: "place", reviewId: "r", reply: "x" })).rejects.toThrow();
    expect(new Set(redirects)).toEqual(new Set([undefined]));
  });
});

describe("parseApiError", () => {
  test("keeps the key of a campaign that was created before the failure", () => {
    const error = parseApiError(400, { code: 400, message: "Not started", data: { campaign_key: "abc" } });
    expect(error.campaignKey).toBe("abc");
  });

  test("keeps both extra details out of what is logged or copied", () => {
    const error = parseApiError(500, { code: 400, message: "Not started", data: { campaign_key: "abc" } });
    expect(error).toMatchObject({ httpStatus: 500, campaignKey: "abc" });
    expect(Object.keys(error)).toEqual(["status", "serverMessage", "codeDesc", "gbpLinkStatus"]);
    expect(inspect(error)).not.toMatch(/httpStatus|campaignKey/);
  });

  test("has no campaign key when the reply has none", () => {
    expect(parseApiError(400, { code: 400, message: "Bad request" }).campaignKey).toBeUndefined();
  });
});
