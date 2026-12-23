import {
  getGbpAttributes,
  getGbpGoogleUpdated,
  getGbpLocation,
  getGbpMetrics,
  getGbpVerification,
  listGbpCustomerMedia,
  listGbpLinks,
  listGbpMedia,
  listGbpPosts,
  listGbpReviews,
  listGbpServices,
} from "../../../../localfalcon.js";
import type { Command, Ctx, Option } from "../commands.js";
import { CliError, EXIT } from "../errors.js";
import { emit } from "../output.js";
import { getCommand, listCommand, pageOf, readOne, requirePlaceId, usage, type ListSpec } from "./shared.js";

export const menu = "Reviews and profile";

const options: Record<string, Option> = {
  "place-id": { type: "string", help: "A location connected to your Google account", required: true },
};

const placeId = (ctx: Ctx) => requirePlaceId(ctx.opts["place-id"] as string);
const describe = (name: string, summary: string) => ({
  path: ["gbp", name],
  summary,
  options,
  examples: [`localfalcon gbp ${name} --place-id ChIJexample123abc456`],
  menu,
});

/** A read that returns one object. */
const single = (name: string, summary: string, read: (key: string, place: string) => Promise<unknown>) =>
  getCommand({
    ...describe(name, summary),
    load(ctx) {
      const place = placeId(ctx);
      return (key) => read(key, place);
    },
  });

type Read = (key: string, place: string, size: number, token?: string) => Promise<unknown>;

const list = (
  name: string,
  summary: string,
  read: Read,
  spec: Pick<ListSpec, "columns" | "text" | "items" | "shown" | "pageSize">,
) =>
  listCommand({
    ...describe(name, summary),
    ...spec,
    load(ctx) {
      const place = placeId(ctx);
      return (key, size, token) => read(key, place, size, token);
    },
  });

/** The reviews reply holds a page for each place ID asked for. Only one is asked for here. */
function reviewsPage(data: any) {
  const location = data?.locations?.[0];
  if (location?.error) {
    throw new CliError(String(location.message || "The reviews could not be read."), EXIT.apiFailure);
  }
  return pageOf(location, "reviews");
}

const reviews = list("reviews", "List Google reviews and their replies", (key, place, size, token) => {
  return listGbpReviews(key, place, undefined, size, undefined, undefined, token);
}, {
  columns: ["review_id", "rating", "reviewer", "date_created", "comment", "reply"],
  text: ["reviewer", "comment", "reply"],
  // The API gives false for a review without a reply.
  shown: (review) => ({ ...review, reply: review.reply || "" }),
  items: reviewsPage,
  pageSize: { max: 50 },
});

const metrics: Command = {
  ...describe("metrics", "Show calls, clicks and other figures from Google"),
  list: true,
  async run(ctx) {
    const place = placeId(ctx);
    const data = await readOne(ctx, (key) => getGbpMetrics(key, place));
    const days = pageOf(data, "days").items;
    const columns = ["date", ...new Set(days.flatMap((day) => Object.keys(day.metrics ?? {})))];
    await emit(ctx, data, { rows: days.map((day) => ({ date: day.date, ...day.metrics })), columns });
  },
};

export const gbpCommands: Command[] = [
  single("profile", "Show the live Business Profile", getGbpLocation),
  {
    ...reviews,
    // A next-page token only works for a single place ID.
    async run(ctx) {
      if (placeId(ctx).includes(",")) throw usage("Only one place ID at a time is supported.");
      await reviews.run(ctx);
    },
  },
  list("posts", "List posts", (key, place, size, token) => listGbpPosts(key, place, undefined, size, token), {
    columns: ["post_id", "topic_type", "state", "date_created", "summary"],
    text: ["summary"],
    items: "posts",
  }),
  list("media", "List your photos and videos", (key, place, size, token) => listGbpMedia(key, place, undefined, undefined, size, token), {
    columns: ["media_id", "media_format", "category", "date_created", "google_url"],
    items: "media",
  }),
  list("customer-media", "List customers' photos and videos", (key, place, size, token) => listGbpCustomerMedia(key, place, undefined, size, token), {
    columns: ["media_id", "media_format", "date_created", "google_url"],
    items: "media",
  }),
  list("services", "List services", listGbpServices, {
    columns: ["name", "service_type_id", "description"],
    text: ["name", "description"],
    items: "services",
  }),
  list("attributes", "List attributes", getGbpAttributes, {
    columns: ["name", "value_type", "values"],
    items: "attributes",
  }),
  metrics,
  list("links", "List booking and ordering links", (key, place, size, token) => listGbpLinks(key, place, undefined, size, token), {
    columns: ["link_id", "action_type", "uri", "is_preferred"],
    items: "links",
  }),
  single("verification", "Show the verification state", getGbpVerification),
  single("google-updates", "Show changes Google suggests", getGbpGoogleUpdated),
];
