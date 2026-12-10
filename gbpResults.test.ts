import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// LF.api answers a review-reply call with HTTP 200 and success:true even when
// some or all of the replies were refused, so the tool has to read the counts
// itself. External I/O is replaced at the HTTP boundary: no test can reach the
// live API.
type Recorded = { url: string; fields: Record<string, string> };
const requests: Recorded[] = [];
let responseBody: unknown = { success: true };
mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { body?: unknown }) => {
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) fields[key] = String(value);
    }
    requests.push({ url: String(url), fields });
    const text = JSON.stringify(responseBody);
    return { ok: true, status: 200, json: async () => JSON.parse(text), text: async () => text };
  },
}));
const { getServer } = await import("./server");
const { runWithRequestSource } = await import("./requestSource");
const { replyOutcomeResult } = await import("./gbpResults");

const active: Array<{ client: Client; server: ReturnType<typeof getServer> }> = [];

async function connect(profile: "normal" | "chatgpt") {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: profile === "chatgpt" ? "chatgpt" : "claude", tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey: "test-only" }]])));
  const client = new Client({ name: "gbp-results-test", version: "1" }, {});
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  active.push({ client, server });
  return client;
}

afterEach(async () => {
  for (const { client, server } of active.splice(0)) {
    await client.close();
    await server.close();
  }
  requests.length = 0;
  responseBody = { success: true };
});

function textOf(result: any): string {
  return result.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
}
/** The lines written by this server, above the blank line and the upstream JSON. */
function summaryOf(result: any): string {
  return textOf(result).split("\n\n")[0];
}

const PLACE = "ChIJ-test-place";
const posted = (reviewId: string) => ({ place_id: PLACE, review_id: reviewId, success: true, error: false, message: false, reply: "Thank you!" });
const refused = (reviewId: string, error: string, message = "Upstream wording that must not be quoted as the reason.") =>
  ({ place_id: PLACE, review_id: reviewId, success: false, error, message });
function replyResponse(results: Array<{ success: boolean }>) {
  const succeeded = results.filter((r) => r.success).length;
  return { code: 200, success: true, message: false, data: { count: results.length, succeeded, failed: results.length - succeeded, results } };
}

describe("review replies say which ones posted", () => {
  test("all replies posted: the result is unchanged", () => {
    const resp = replyResponse([posted("review-1"), posted("review-2")]);
    const result = replyOutcomeResult(resp);
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(resp, null, 2) }]);
  });

  test("some replies failed: an error that names both groups", () => {
    const resp = replyResponse([posted("review-1"), refused("review-2", "REPLY_TOO_LONG"), posted("review-3")]);
    const result = replyOutcomeResult(resp);
    expect(result.isError).toBe(true);
    const lines = textOf(result).split("\n");
    expect(lines[0]).toBe("2 of 3 replies were posted; 1 were not. The posted ones are live: do not send them again.");
    expect(lines[1]).toBe("Posted: review-1, review-3");
    expect(lines[2]).toBe("Not posted: review-2 (the reply is too long)");
    expect(lines[3]).toBe("");
    // The upstream reply follows, as it is returned today.
    expect(textOf(result).split("\n\n").slice(1).join("\n\n")).toBe(JSON.stringify(resp, null, 2));
    expect(summaryOf(result)).not.toContain("Upstream wording");
  });

  test("a single failed reply is an error too", () => {
    const result = replyOutcomeResult(replyResponse([refused("review-1", "GBP_NOT_LINKED")]));
    expect(result.isError).toBe(true);
    expect(summaryOf(result)).toBe("0 of 1 replies were posted; 1 were not. Nothing was posted.\nNot posted: review-1 (this location is not connected to Google)");
    expect(textOf(result)).not.toContain("Posted: ");
    expect(textOf(result)).not.toContain("do not send them again");
  });

  test("every known error code has its own reason, taken from the code and never from the message", () => {
    const reasons: Record<string, string> = {
      GBP_NOT_LINKED: "this location is not connected to Google",
      GBP_REAUTH_REQUIRED: "the Google connection needs to be renewed",
      REPLY_TOO_LONG: "the reply is too long",
      MISSING_PARAMETERS: "place_id, review_id or reply was missing",
      GBP_INVALID_REQUEST: "the request was not valid",
    };
    for (const [code, reason] of Object.entries(reasons)) {
      const result = replyOutcomeResult(replyResponse([posted("review-1"), refused("review-2", code)]));
      expect(summaryOf(result), code).toContain(`Not posted: review-2 (${reason})`);
    }
  });

  test("an unknown error code gets the generic reason", () => {
    const result = replyOutcomeResult(replyResponse([posted("review-1"), refused("review-2", "SOMETHING_NEW")]));
    expect(result.isError).toBe(true);
    expect(summaryOf(result)).toContain("Not posted: review-2 (Google did not accept it)");
  });

  test("a failed entry with no review ID is still listed", () => {
    const result = replyOutcomeResult(replyResponse([posted("review-1"), { place_id: false, review_id: false, success: false, error: "GBP_INVALID_REQUEST", message: "x" } as any]));
    expect(summaryOf(result)).toContain("Not posted: (no review ID) (the request was not valid)");
  });

  test("a reply without the counts is passed through", () => {
    for (const resp of [{ success: true, data: {} }, { success: true }, { success: true, data: { failed: 0, results: [] } }, { success: true, data: { failed: "1" } }, null]) {
      const result = replyOutcomeResult(resp);
      expect(result.isError).toBeUndefined();
      expect(result.content).toEqual([{ type: "text", text: JSON.stringify(resp, null, 2) }]);
    }
  });

  for (const profile of ["normal", "chatgpt"] as const) {
    test(`through the tool, a partly failed batch is an error on the ${profile} profile and is sent once`, async () => {
      responseBody = replyResponse([posted("review-1"), refused("review-2", "REPLY_TOO_LONG", "Replies are limited to 4096 characters."), posted("review-3")]);
      const client = await connect(profile);
      const result: any = await client.callTool({
        name: "manageLocalFalconGbpReviewReplies",
        arguments: { action: "reply", replies: ["review-1", "review-2", "review-3"].map((id) => ({ place_id: PLACE, review_id: id, reply: "Thank you!" })) },
      });
      expect(result.isError).toBe(true);
      expect(summaryOf(result)).toBe([
        "2 of 3 replies were posted; 1 were not. The posted ones are live: do not send them again.",
        "Posted: review-1, review-3",
        "Not posted: review-2 (the reply is too long)",
      ].join("\n"));
      expect(summaryOf(result)).not.toMatch(/plan|pricing|upgrade|purchase|checkout|recharge/i);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toContain("/gbp/reply-review/");
    });

    test(`through the tool, a fully posted batch is a normal result on the ${profile} profile`, async () => {
      responseBody = replyResponse([posted("review-1")]);
      const client = await connect(profile);
      const result: any = await client.callTool({
        name: "manageLocalFalconGbpReviewReplies",
        arguments: { action: "reply", placeId: PLACE, reviewId: "review-1", reply: "Thank you!" },
      });
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(textOf(result))).toEqual(responseBody as any);
      expect(requests).toHaveLength(1);
    });
  }
});
