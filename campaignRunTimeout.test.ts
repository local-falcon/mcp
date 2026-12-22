import { afterEach, describe, expect, mock, test } from "bun:test";

// A campaign run spends credits and is sent once. When the reply does not arrive in
// time the run may already be queued, so the result has to say not to run it again.
// External I/O is replaced at the HTTP boundary: no test can reach the live API.
const requests: string[] = [];
let failure: Error | undefined;
mock.module("node-fetch", () => ({
  default: async (url: unknown) => {
    requests.push(String(url));
    if (failure) throw failure;
    const text = JSON.stringify({ code: 200, success: true, message: "4 scans queued successfully." });
    return { ok: true, status: 200, json: async () => JSON.parse(text), text: async () => text };
  },
}));
const { runLocalFalconCampaign } = await import("./localfalcon");

afterEach(() => {
  requests.length = 0;
  failure = undefined;
});

describe("runLocalFalconCampaign when the reply does not arrive", () => {
  test("a timeout is sent once and answers that the run must not be repeated", async () => {
    failure = Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
    const result = await runLocalFalconCampaign("test-only", "abc123");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("/campaigns/run");
    expect(result.campaign_key).toBe("abc123");
    expect(result._mcp_note).toContain("Do NOT retry runLocalFalconCampaign");
  });

  test("another network failure is still an error, and is sent once", async () => {
    failure = new Error("connect ECONNREFUSED");
    await expect(runLocalFalconCampaign("test-only", "abc123")).rejects.toThrow("ECONNREFUSED");
    expect(requests).toHaveLength(1);
  });
});
