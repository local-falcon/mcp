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
  if (postedIds.length) lines.push(`Posted: ${postedIds.join(", ")}`);
  for (const entry of notPosted) {
    const reason = (typeof entry?.error === "string" && REPLY_FAILURE_REASONS[entry.error]) || REPLY_FAILURE_OTHER;
    lines.push(`Not posted: ${reviewIdOf(entry)} (${reason})`);
  }

  return {
    isError: true,
    content: [{ type: "text", text: `${lines.join("\n")}\n\n${JSON.stringify(resp, null, 2)}` }],
  };
}
