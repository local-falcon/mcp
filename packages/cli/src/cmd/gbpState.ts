import { getGbpLocation, listGbpPosts, listGbpReviews } from "../../../../localfalcon.js";
import { callApi } from "../api.js";
import type { Io } from "../commands.js";
import { CliError, EXIT } from "../errors.js";
import { dataOf } from "./shared.js";

/** One change to a field, as it is shown. */
export type Change = { field: string; now: string | null; next: string };

/** Everything that is approved: what was shown, and what will be sent. */
export type Edit = {
  action: string;
  business: { place_id: string; name: string; address: string | null };
  /** The review or post. */
  target?: string;
  /** What is shown next to the changes, such as the review that is replied to. */
  about: [label: string, value: string][];
  changes: Change[];
  send: object;
};

/** What an edit comes to, worked out from what is on Google now. */
export type Planned = {
  about?: Edit["about"];
  changes: Change[];
  /** What sending it would take away. */
  removed?: string[];
  /** Lines under the changes. */
  notes?: string[];
  /** Only what differs. */
  send: object;
};

export const unreadable = (what: string) => new CliError(`Local Falcon sent ${what} that could not be read. Nothing was sent.`, EXIT.apiFailure);

/** JSON with the names in order, so that equal values are always the same text. */
export function stable(value: unknown): string {
  return JSON.stringify(value, (_name, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
}

/** One line end and no space around, as texts are both compared and sent. */
export const clean = (text: string) => text.replace(/\r\n?/g, "\n").trim();

/** An object in a reply. An empty one can arrive as an empty list, and a missing one is empty. */
export function objectIn(value: unknown, what: string): Record<string, unknown> {
  if (value === undefined || value === null || value === false || (Array.isArray(value) && !value.length)) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw unreadable(what);
  return value as Record<string, unknown>;
}

export function listIn(value: unknown, what: string): unknown[] {
  if (value === undefined || value === null || value === false) return [];
  if (!Array.isArray(value)) throw unreadable(what);
  return value;
}

/** A text in a reply, or null where there is none. */
export function textIn(value: unknown, what: string): string | null {
  if (value === undefined || value === null || value === false) return null;
  if (typeof value !== "string") throw unreadable(what);
  return clean(value) || null;
}

/** An address on one line. */
export function addressText(value: unknown): string | null {
  const what = "an address";
  const address = objectIn(value, what);
  const parts = [...listIn(address.addressLines, what), ...["sublocality", "locality", "administrativeArea", "postalCode", "regionCode"].map((name) => address[name])];
  return parts.map((part) => textIn(part, what)?.replaceAll("\n", " ")).filter(Boolean).join(", ") || null;
}

/** The live profile. */
export async function readLocation(io: Io, key: string, place: string): Promise<Record<string, unknown>> {
  const location = objectIn(dataOf(io, await callApi(io, () => getGbpLocation(key, place))), "a profile");
  if (!textIn(location.title, "a profile")) throw unreadable("a profile");
  return location;
}

/** One review, which must be the one asked for. */
export async function readReview(io: Io, key: string, place: string, id: string): Promise<Record<string, unknown>> {
  const data = dataOf(io, await callApi(io, () => listGbpReviews(key, place, id)));
  const answer = data?.locations?.[0];
  if (answer?.error) throw new CliError(String(answer.message || "The review could not be read."), EXIT.apiFailure);
  const review = answer?.reviews?.[0];
  if (review?.review_id !== id) throw unreadable("a review");
  return review;
}

/** One post, which must be the one asked for. */
export async function readPost(io: Io, key: string, place: string, id: string): Promise<Record<string, unknown>> {
  const post = dataOf(io, await callApi(io, () => listGbpPosts(key, place, id)))?.posts?.[0];
  if (post?.post_id === undefined || String(post.post_id) !== id) throw unreadable("a post");
  return post;
}
