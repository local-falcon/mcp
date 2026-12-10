import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

// ════════════════════════════════════════════════════════════════════════════
// Business Profile replies whose HTTP status does not tell the whole story
// ════════════════════════════════════════════════════════════════════════════
//
// LF.api answers some /gbp/* calls with HTTP 200 and success:true while the
// useful part of the answer sits inside `data`. The tool handlers in server.ts
// pass such a reply through these helpers so the result says what happened.
// Everything here is built from the reply alone and adds response data only: no
// tool description or schema depends on it.

function jsonResult(resp: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
}

// Keyed on LF.internal's machine-readable `error`, never on its `message`,
// which for a refusal by Google is Google's own text.
const REPLY_FAILURE_REASONS: Record<string, string> = {
  GBP_NOT_LINKED: "this location is not connected to Google",
  GBP_REAUTH_REQUIRED: "the Google connection needs to be renewed",
  REPLY_TOO_LONG: "the reply is too long",
  MISSING_PARAMETERS: "place_id, review_id or reply was missing",
  GBP_INVALID_REQUEST: "the request was not valid",
};
const REPLY_FAILURE_OTHER = "Google did not accept it";

function reviewIdOf(entry: any): string {
  return typeof entry?.review_id === "string" && entry.review_id.trim() ? entry.review_id.trim() : "(no review ID)";
}

/**
 * The result of a review-reply call (`gbp/reply-review`).
 *
 * The reply is `data: { count, succeeded, failed, results: [{ place_id,
 * review_id, success, error, message, reply? }] }`, for one reply as for a
 * batch, and it is HTTP 200 with success:true even when replies were refused.
 * When any failed, the result is an error that names which reviews were replied
 * to and which were not, so a partly failed batch is not read as done and a
 * retry does not post the ones that worked a second time. Otherwise the JSON is
 * returned as it always was.
 */
export function replyOutcomeResult(resp: any): CallToolResult {
  const data = resp?.data;
  const failed = data?.failed;
  if (typeof failed !== "number" || !(failed > 0)) return jsonResult(resp);

  const results: any[] = Array.isArray(data.results) ? data.results : [];
  const postedIds = results.filter((entry) => entry?.success === true).map(reviewIdOf);
  const notPosted = results.filter((entry) => entry?.success !== true);
  const succeeded = typeof data.succeeded === "number" ? data.succeeded : postedIds.length;
  const count = typeof data.count === "number" ? data.count : succeeded + failed;

  const lines = [
    `${succeeded} of ${count} replies were posted; ${failed} were not. ` +
      (succeeded > 0 ? "The posted ones are live: do not send them again." : "Nothing was posted."),
  ];
  // The failures come first: they are what the reader acts on, and a recorder
  // that keeps only the start of an error text (MCP Analytics keeps 2,000
  // characters) still sees every reason when the list of posted IDs is long.
  for (const entry of notPosted) {
    const reason = (typeof entry?.error === "string" && REPLY_FAILURE_REASONS[entry.error]) || REPLY_FAILURE_OTHER;
    lines.push(`Not posted: ${reviewIdOf(entry)} (${reason})`);
  }
  if (postedIds.length) lines.push(`Posted: ${postedIds.join(", ")}`);

  return {
    isError: true,
    content: [{ type: "text", text: `${lines.join("\n")}\n\n${JSON.stringify(resp, null, 2)}` }],
  };
}

const REVIEW_PAGE_MAX = 50;
const MORE_REVIEWS =
  "More are available: call again with this placeId alone and nextToken set to this next_token.";
const PAGE_SIZE_NOTE = `A page holds at most ${REVIEW_PAGE_MAX} reviews per location; use nextToken for more.`;

/** A location's entry with `note` placed straight after `next_token`, ahead of the review list. */
function withNoteAfterToken(location: Record<string, unknown>, note: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(location)) {
    out[key] = value;
    if (key === "next_token") out.note = note;
  }
  return out;
}

/**
 * Says, inside a reviews reply (`gbp/reviews`), when more pages exist.
 *
 * The reply is `data: { count, locations: [{ place_id, total_reviews,
 * average_rating, count, next_token, reviews } | { place_id, error, message,
 * reviews: [] }] }`. A page holds at most 50 reviews per location whatever
 * `limit` asks for, and a `next_token` works only with a single Place ID. A
 * caller that sees 50 reviews and no explanation takes them for all of them.
 *
 *  - Each location with a `next_token` gains a `note`. `total_reviews` is the
 *    profile's total, not the total after a rating or unanswered filter, so the
 *    note states it as the profile's total rather than as "N of M".
 *  - A requested limit above 50 adds `data.page_size_note`.
 *
 * Returns a copy; the reply itself is returned when there is nothing to add.
 */
export function withReviewPaging<T>(resp: T, requestedLimit?: number): T {
  const data = (resp as any)?.data;
  if (!data || typeof data !== "object" || !Array.isArray(data.locations)) return resp;

  let noted = false;
  const locations = data.locations.map((location: any) => {
    if (!location || typeof location !== "object" || Array.isArray(location) || !location.next_token) return location;
    noted = true;
    const shown = typeof location.count === "number"
      ? location.count
      : Array.isArray(location.reviews) ? location.reviews.length : undefined;
    const sentences: string[] = [];
    if (shown !== undefined) {
      sentences.push(typeof location.total_reviews === "number"
        ? `Showing ${shown} reviews on this page; the profile has ${location.total_reviews} in total.`
        : `Showing ${shown} reviews on this page.`);
    }
    sentences.push(MORE_REVIEWS);
    return withNoteAfterToken(location, sentences.join(" "));
  });

  const overPage = typeof requestedLimit === "number" && requestedLimit > REVIEW_PAGE_MAX;
  if (!noted && !overPage) return resp;

  const { locations: _locations, ...rest } = data;
  return {
    ...(resp as any),
    data: { ...rest, ...(overPage ? { page_size_note: PAGE_SIZE_NOTE } : {}), locations },
  };
}
