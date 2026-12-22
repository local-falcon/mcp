import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// The API answers a review-reply call with HTTP 200 and success:true even when
// some or all of the replies were refused, so the tool has to read the counts
// itself. External I/O is replaced at the HTTP boundary: no test can reach the
// live API.
type Recorded = { url: string; fields: Record<string, string> };
const requests: Recorded[] = [];
let responseBody: unknown = { success: true };
// Set, the request never gets an answer: the fetch rejects with this.
let failure: Error | undefined;
mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { body?: unknown }) => {
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) fields[key] = String(value);
    }
    requests.push({ url: String(url), fields });
    if (failure) throw failure;
    const text = JSON.stringify(responseBody);
    return { ok: true, status: 200, json: async () => JSON.parse(text), text: async () => text };
  },
}));
const { getServer } = await import("./server");
const { runWithRequestSource } = await import("./requestSource");
const { replyOutcomeResult, withReviewPaging } = await import("./gbpResults");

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
  failure = undefined;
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
    expect(lines[1]).toBe("Not posted: review-2 (the reply is too long)");
    expect(lines[2]).toBe("Posted: review-1, review-3");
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
        "Not posted: review-2 (the reply is too long)",
        "Posted: review-1, review-3",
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
      // An account's first success of the day also carries a note (aiVisibilityNudge.e2e.test.ts).
      const { ai_visibility, ...reply } = JSON.parse(textOf(result));
      expect(reply).toEqual(responseBody as any);
      expect(requests).toHaveLength(1);
    });
  }
});

// gbp/reviews returns one page per location: at most 50 reviews, with a
// next_token when more exist. total_reviews is the profile's total, not the
// total after a rating or unanswered filter.
const MORE = "More are available: call again with this placeId alone and nextToken set to this next_token.";
const PAGE_SIZE_NOTE = "A page holds at most 50 reviews per location; use nextToken for more.";
const review = (id: string) => ({ review_id: id, rating: 5, comment: "Great", reply: false });
const fullPage = () => ({ place_id: PLACE, total_reviews: 312, average_rating: "4.600", count: 2, next_token: "token-abc", reviews: [review("r1"), review("r2")] });
const lastPage = () => ({ place_id: "ChIJ-other-place", total_reviews: 2, average_rating: "5.000", count: 2, next_token: false, reviews: [review("r3"), review("r4")] });
const failedLocation = () => ({ place_id: "ChIJ-third-place", error: "GBP_NOT_LINKED", message: "This location is not connected to a Google account.", reviews: [] });
const reviewsResponse = (...locations: unknown[]) => ({ code: 200, success: true, message: false, data: { count: locations.length, locations } });

describe("the reviews reply says when more pages exist", () => {
  test("a location with a next_token gains a note with its count and the profile total", () => {
    const resp = reviewsResponse(fullPage());
    const out: any = withReviewPaging(resp);
    expect(out.data.locations[0].note).toBe(`Showing 2 reviews on this page; the profile has 312 in total. ${MORE}`);
    // Everything else is as it came, and the caller's object is not changed.
    const { note: _note, ...rest } = out.data.locations[0];
    expect(rest).toEqual(fullPage());
    expect(out.data.count).toBe(1);
    expect(out.data.page_size_note).toBeUndefined();
    expect(resp).toEqual(reviewsResponse(fullPage()));
  });

  test("without a numeric total_reviews the note leaves the total out", () => {
    const out: any = withReviewPaging(reviewsResponse({ ...fullPage(), total_reviews: false }));
    expect(out.data.locations[0].note).toBe(`Showing 2 reviews on this page. ${MORE}`);
  });

  test("a location without a next_token, and one holding an error, are unchanged", () => {
    const resp = reviewsResponse(lastPage(), failedLocation(), fullPage());
    const out: any = withReviewPaging(resp);
    expect(out.data.locations[0]).toEqual(lastPage());
    expect(out.data.locations[1]).toEqual(failedLocation());
    expect(out.data.locations[2].note).toContain("Showing 2 reviews on this page");
    // Nothing to say: the same object comes back.
    const quiet = reviewsResponse(lastPage(), failedLocation());
    expect(withReviewPaging(quiet)).toBe(quiet);
    expect(withReviewPaging(quiet, 50)).toBe(quiet);
  });

  test("a requested limit above 50 adds the page-size note; 50 does not", () => {
    const over: any = withReviewPaging(reviewsResponse(lastPage()), 100);
    expect(over.data.page_size_note).toBe(PAGE_SIZE_NOTE);
    expect(over.data.locations[0]).toEqual(lastPage());
    expect((withReviewPaging(reviewsResponse(lastPage()), 51) as any).data.page_size_note).toBe(PAGE_SIZE_NOTE);
    expect((withReviewPaging(reviewsResponse(lastPage()), 50) as any).data.page_size_note).toBeUndefined();
    expect((withReviewPaging(reviewsResponse(fullPage()), 50) as any).data.page_size_note).toBeUndefined();
  });

  test("a reply with no data.locations is returned unchanged", () => {
    for (const resp of [{ success: true }, { success: true, data: {} }, { success: true, data: { locations: "x" } }, { success: true, data: [] }, null, "text"]) {
      expect(withReviewPaging(resp as any, 100)).toBe(resp as any);
    }
  });

  for (const profile of ["normal", "chatgpt"] as const) {
    test(`through the tool on the ${profile} profile, limit 100 is still accepted and sent, and the reply carries both notes`, async () => {
      responseBody = reviewsResponse(fullPage(), lastPage());
      const client = await connect(profile);
      const result: any = await client.callTool({ name: "listLocalFalconGbpReviews", arguments: { placeId: `${PLACE},ChIJ-other-place`, limit: 100 } });
      expect(result.isError).toBeUndefined();
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toContain("/gbp/reviews/");
      expect(requests[0].fields.limit).toBe("100");
      const body = JSON.parse(textOf(result));
      expect(body.data.page_size_note).toBe(PAGE_SIZE_NOTE);
      expect(body.data.locations[0].note).toBe(`Showing 2 reviews on this page; the profile has 312 in total. ${MORE}`);
      expect(body.data.locations[0].next_token).toBe("token-abc");
      expect(body.data.locations[1]).toEqual(lastPage());
      expect(`${body.data.page_size_note} ${body.data.locations[0].note}`).not.toMatch(/plan|pricing|upgrade|purchase|checkout|recharge/i);
    });
  }

  test("through the tool, a last page with no limit given is returned exactly as it came", async () => {
    responseBody = reviewsResponse(lastPage());
    const client = await connect("normal");
    const result: any = await client.callTool({ name: "listLocalFalconGbpReviews", arguments: { placeId: "ChIJ-other-place" } });
    expect(textOf(result)).toBe(JSON.stringify(responseBody, null, 2));
    expect(requests[0].fields.limit).toBeUndefined();
  });
});

describe("a review reply that gets no answer", () => {
  const UNKNOWN = "No answer came back from Google within 60 seconds, so it isn't known whether the reply or replies were posted. Check the reviews with listLocalFalconGbpReviews before sending again. Sending the same reply to the same review again replaces it; it doesn't add a second reply.";
  const timedOut = () => Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
  const batch = { action: "reply", replies: ["review-1", "review-2"].map((id) => ({ place_id: PLACE, review_id: id, reply: "Thank you!" })) };
  const replyCalls = () => requests.filter((r) => r.url.includes("/gbp/reply-review/"));

  test("is an error that says the result is unknown, and is sent once", async () => {
    failure = timedOut();
    const result: any = await (await connect("normal")).callTool({ name: "manageLocalFalconGbpReviewReplies", arguments: batch });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(UNKNOWN);
    expect(textOf(result)).not.toContain("Nothing was posted");
    expect(replyCalls()).toHaveLength(1);
  });

  test("on the ChatGPT profile it still reads as an unconfirmed result", async () => {
    failure = timedOut();
    const result: any = await (await connect("chatgpt")).callTool({ name: "manageLocalFalconGbpReviewReplies", arguments: batch });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("The Local Falcon result could not be confirmed. The action may still be processing; check its status before trying again.");
    expect(replyCalls()).toHaveLength(1);
  });

  test("it waits 60 seconds, and keeps the original error as the cause", async () => {
    failure = timedOut();
    const { replyToGbpReviews } = await import("./localfalcon");
    const error: any = await replyToGbpReviews("test-only", { placeId: PLACE, reviewId: "review-1", reply: "Thank you!" }).catch((e) => e);
    expect(error.message).toBe(UNKNOWN);
    expect(error.cause.message).toBe("Request timed out after 60000ms");
  });

  test("any other failure keeps its own message", async () => {
    failure = new Error("certificate has expired");
    const result: any = await (await connect("normal")).callTool({ name: "manageLocalFalconGbpReviewReplies", arguments: batch });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("certificate has expired");
  });
});
