import {
  fetchAllLocalFalconLocations,
  fetchLocalFalconLocationGroups,
  saveLocalFalconBusinessLocationToAccount,
  searchForLocalFalconBusinessLocation,
  withSavedMatchNote,
} from "../../../../localfalcon.js";
import { callApi, callSpending, outcomeUnknown } from "../api.js";
import type { Command, Ctx } from "../commands.js";
import { getApiKey } from "../config.js";
import { approvalOptions, approve, emitSent, maxCredits, nothingSent } from "../credits.js";
import { CliError, EXIT } from "../errors.js";
import { emit } from "../output.js";
import { searchSavedPlaces } from "../savedPlaces.js";
import { withInterrupt, type Interrupt } from "../wait.js";
import { listCommand, oneArgument, requirePlaceId, textOption, usage } from "./shared.js";

const menu = "Locations";

/** Number() also reads forms such as 0x10, so the value it read is what is sent. The API takes a plain "0" as missing. */
export const degrees = (value: unknown) => (Number(value) === 0 ? "0.0" : String(Number(value)));

/** A coordinate option, as it is sent. */
export function coordinate(ctx: Ctx, name: "lat" | "lng", most: number): string | undefined {
  const value = textOption(ctx, name);
  if (value !== undefined && !(Math.abs(Number(value)) <= most)) throw usage(`--${name} must be a number from -${most} to ${most}.`);
  return value === undefined ? undefined : degrees(value);
}

const addCommand: Command = {
  path: ["locations", "add"],
  summary: "Save a business to your locations",
  args: "<place-id>",
  options: {
    platform: { type: "string", help: "Where the place ID is from", choices: ["google", "apple"], default: "google" },
    name: { type: "string", help: "Business name (required for Apple)" },
    lat: { type: "string", help: "Latitude (required for Apple)" },
    lng: { type: "string", help: "Longitude (required for Apple)" },
  },
  examples: [
    "localfalcon locations add ChIJexample123abc456",
    'localfalcon locations add I1A2B3C4D5E6 --platform apple --name "Example Cafe" --lat 40.71 --lng -74.00',
  ],
  menu,
  async run(ctx) {
    const platform = ctx.opts.platform as "google" | "apple";
    const placeId = requirePlaceId(oneArgument(ctx, "place ID"));
    const name = textOption(ctx, "name");
    const lat = coordinate(ctx, "lat", 90);
    const lng = coordinate(ctx, "lng", 180);
    if (platform === "apple") {
      const missing = Object.entries({ name, lat, lng }).filter(([, value]) => value === undefined);
      if (missing.length) throw usage(`Apple locations also need ${missing.map(([option]) => `--${option}`).join(", ")}.`);
    }
    const { key } = getApiKey(ctx.io);
    const reply = await callApi(ctx.io, () => saveLocalFalconBusinessLocationToAccount(key, platform, placeId, name, lat, lng));
    // This reply is not a refusal, but it means that either the place is saved already or there is no such place.
    if (/cannot be found/i.test(String(reply?.message))) {
      const saved = await callApi(ctx.io, () => searchSavedPlaces(key, { placeId }, "100"));
      if (!saved?.data?.locations?.length) {
        throw new CliError("That place ID was not found, so nothing was saved. Find it with: localfalcon locations search", EXIT.apiFailure);
      }
      return emit(ctx, { place_id: placeId, platform, message: "This business is already saved in your account." });
    }
    // The reply's message can say the location was already saved, so it is passed on.
    await emit(ctx, { place_id: placeId, platform, message: reply?.message });
  },
};

async function runSearch(ctx: Ctx, interrupt: Interrupt): Promise<void> {
  const { io, args, opts } = ctx;
  const name = args.join(" ").trim();
  if (!name) throw usage("Give the name of a business.");
  const near = textOption(ctx, "near");
  maxCredits(ctx);
  const { key } = getApiKey(io);
  await approve(ctx, key, { credits: 2, atMost: true, note: "New accounts may have free searches." }, "This search", interrupt);
  if (interrupt.pressed) nothingSent();

  const sending = ["The search", "localfalcon account"] as const;
  const reply = await interrupt.race(
    () => callSpending(io, ...sending, () => searchForLocalFalconBusinessLocation(key, name, opts.platform as string, near)),
    () => { throw outcomeUnknown(...sending); },
  );
  const { results, credits_used: used, free_searches_left: free } = reply?.data ?? {};
  if (Array.isArray(results)) {
    io.wentThrough("The search");
    io.err("Search accepted. Do not run it again.\n");
  }
  const notes = [
    typeof used === "number" ? `This search used ${used} credit${used === 1 ? "" : "s"}.` : "Local Falcon did not say how many credits this search used.",
  ];
  if (typeof free === "number") notes.push(`Free searches left: ${free}.`);
  io.err(`${notes.join(" ")}\n`);
  if (!Array.isArray(results)) throw outcomeUnknown(...sending, { reason: "The reply could not be read." });

  const { already_saved_matches: saved } = withSavedMatchNote(reply);
  if (saved) {
    const left = saved === 1 ? "1 match was left out because it is" : `${saved} matches were left out because they are`;
    io.err(`${left} already saved in your account. See your saved locations with "localfalcon locations list".\n`);
  }
  await emitSent(ctx, interrupt, "The search", results, { rows: results, columns: ["name", "address", "place_id"], text: ["name", "address"] });
}

const searchCommand: Command = {
  path: ["locations", "search"],
  summary: "Find a business and its place ID on Google or Apple Maps",
  args: "<name>",
  options: {
    near: { type: "string", help: "City, region or country to search near" },
    platform: { type: "string", help: "Where to search", choices: ["google", "apple"], default: "google" },
    ...approvalOptions,
  },
  examples: ['localfalcon locations search "Example Cafe" --near "Boston, MA"', 'localfalcon locations search "Example Cafe" --near "Boston, MA" --max-credits 2'],
  credits: "up to 2; new accounts may have free searches",
  list: true,
  menu,
  run: (ctx) => withInterrupt((interrupt) => runSearch(ctx, interrupt)),
};

export const locationCommands: Command[] = [
  listCommand({
    path: ["locations", "list"],
    summary: "List your saved locations",
    options: {
      query: { type: "string", help: "Match name, address, place ID or store code" },
      connected: { type: "boolean", help: "Only locations connected to a Google account, which the gbp commands need" },
    },
    examples: ["localfalcon locations list --query cafe", "localfalcon locations list --connected"],
    menu,
    columns: ["name", "address", "place_id", "platform"],
    text: ["name", "address"],
    items: "locations",
    load(ctx) {
      const query = textOption(ctx, "query");
      const connected = ctx.opts.connected === true;
      if (query === undefined) return (key, size, token) => fetchAllLocalFalconLocations(key, undefined, undefined, String(size), token, connected);
      const find = /^ChIJ[\w-]{16,}$/.test(query.trim()) ? { placeId: query.trim() } : { text: query };
      return (key, size, token) => searchSavedPlaces(key, find, String(size), token, connected);
    },
  }),
  listCommand({
    path: ["locations", "groups"],
    summary: "List your location groups",
    note: "A group can have thousands of locations, so their place IDs are left out unless --place-ids is given.",
    options: {
      query: { type: "string", help: "Match group name or key" },
      "place-ids": { type: "boolean", help: "Include the place IDs of each group's locations, in JSON" },
    },
    examples: ["localfalcon locations groups --query north", "localfalcon locations groups --query north --place-ids"],
    menu,
    columns: ["name", "key", "type", "location_count"],
    text: ["name"],
    items: "groups",
    kept: ({ opts }, { place_ids, ...group }) => (opts["place-ids"] ? { ...group, place_ids } : group),
    load(ctx) {
      const query = textOption(ctx, "query");
      return (key, size, token) => fetchLocalFalconLocationGroups(key, String(size), query, token);
    },
  }),
  addCommand,
  searchCommand,
];
