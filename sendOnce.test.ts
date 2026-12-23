import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { inspect } from "node:util";

// Creating or resuming a campaign can spend credits. A caller that must not risk
// sending it twice asks for one attempt.
// External I/O is replaced at the HTTP boundary: no test can reach the live API.
const requests: string[] = [];
mock.module("node-fetch", () => ({
  default: async (url: unknown) => {
    requests.push(String(url));
    throw new Error("network down");
  },
}));
const { createLocalFalconCampaign, parseApiError, resumeLocalFalconCampaign } = await import("./localfalcon");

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
