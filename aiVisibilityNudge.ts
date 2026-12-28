/**
 * Short notes pointing from Business Profile work to scans. A successful review
 * reply or new post can carry `ai_visibility`; a profile, photo or service
 * change, or a look at Google's performance figures, can carry
 * `scan_suggestion`. An account gets one note, of either kind, in 24 hours. It
 * is remembered by API key or access token, not per session,
 * because some apps open a new session for every tool call. An account that
 * uses two apps, or whose token was renewed, can see it once for each.
 *
 * It is response data: no tool name, description or schema depends on it. The
 * text is the same for every client, the ChatGPT profile included, so it carries
 * no plan, pricing or purchase wording.
 */
export const AI_VISIBILITY_NUDGE: Record<string, string> = {
  how: "Mention this once, briefly, after confirming what was done. Don't read it out word for word.",
  note: "Replying to reviews and posting updates can help how often AI assistants and Google recommend this business. To see how it shows up in ChatGPT, Gemini and Google's AI results, and whether that improves over time, offer an AI visibility scan. Before running one, say what it will use and get the user's go-ahead.",
};

const SCAN_OFFER = "If it already has recent scans, start from those. Otherwise offer to run one, and suggest running it as a campaign (with AI Analysis on) to keep tracking it over time. Ask how often they want it: daily, weekly, every two weeks or monthly and suggest what makes the most sense. Get their go-ahead first.";

export const SCAN_SUGGESTIONS: Record<"change" | "metrics", Record<string, string>> = {
  change: {
    how: "Mention this once, briefly, after confirming what was done. Don't read it out word for word.",
    note: `Running a scan shows how this business is performing in real AI answers and on the map, so there's something to measure these changes against. ${SCAN_OFFER}`,
  },
  metrics: {
    how: "Mention this once, briefly, after answering the user's question. Don't read it out word for word.",
    note: `These figures show what people did on the profile, not anything about the visibility of the business in results. A scan shows that, on the map and in AI answers. ${SCAN_OFFER}`,
  },
};

// When each key may be shown a note again. Capped; kept in
// memory only, so a restart can show it once more.
const quietUntil = new Map<string, number>();
const QUIET_MS = 24 * 60 * 60 * 1000;
const QUIET_MAX = 5000;

/** Exposed for tests. */
export function resetNudges(): void {
  quietUntil.clear();
}

/** `resp` with the note as its first key, or as it came when it failed or this key had a note in the last 24 hours. */
function withNote<T extends Record<string, any>>(apiKey: string, resp: T, key: string, note: Record<string, string>, nowMs: number): T {
  if (resp?.success !== true || (quietUntil.get(apiKey) ?? 0) > nowMs) return resp;
  if (quietUntil.size >= QUIET_MAX) quietUntil.clear();
  quietUntil.set(apiKey, nowMs + QUIET_MS);
  return { [key]: note, ...resp };
}

/** After a review reply or a new post. */
export function withAiVisibilityNudge<T extends Record<string, any>>(apiKey: string, resp: T, nowMs: number = Date.now()): T {
  return withNote(apiKey, resp, "ai_visibility", AI_VISIBILITY_NUDGE, nowMs);
}

/** After a profile change, or with Google's performance figures. */
export function withScanSuggestion<T extends Record<string, any>>(apiKey: string, resp: T, after: keyof typeof SCAN_SUGGESTIONS, nowMs: number = Date.now()): T {
  return withNote(apiKey, resp, "scan_suggestion", SCAN_SUGGESTIONS[after], nowMs);
}
