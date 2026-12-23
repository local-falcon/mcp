import type { createLocalFalconCampaign } from "../../../../localfalcon.js";
import type { Ctx, Option } from "../commands.js";
import { AI_PLATFORMS, MAP_PLATFORMS, platformScans, type CampaignInput, type KeywordType } from "../credits.js";
import { isDate, monthFirst, readFileFields, requirePlaceId, usage } from "./shared.js";

type Params = Parameters<typeof createLocalFalconCampaign>[1];

const GRIDS = ["3", "5", "7", "9", "11", "13", "15", "17", "19", "21"];
const UNITS = ["mi", "km"];
const KEYWORD_TYPES = ["traditional", "ai", "both"];
const PLATFORMS = [...MAP_PLATFORMS, ...AI_PLATFORMS];

/** How often each frequency repeats. */
const REPEATS: Record<string, string | undefined> = {
  "one-time": undefined,
  daily: "every day",
  weekly: "every week",
  biweekly: "every 2 weeks",
  monthly: "every month",
  "every-2-weeks": "every 2 weeks",
  "every-3-weeks": "every 3 weeks",
  "every-4-weeks": "every 4 weeks",
};

/** The fields of a campaign that have an option, by the name they have in a file. */
const FIELD_OPTIONS: Record<string, string> = {
  name: "name",
  placeId: "place-id",
  keyword: "keyword",
  gridSize: "grid",
  radius: "radius",
  measurement: "unit",
  frequency: "frequency",
  startDate: "start-date",
  startTime: "start-time",
  platforms: "platforms",
  keywordType: "keyword-type",
  aiAnalysis: "ai-analysis",
};
/** These change single locations, or send email to the people named, so they are only taken from a file. */
const FILE_ONLY = ["locationSettings", "notify", "emailRecipients", "emailSubject", "emailBody"];
const FILE_FIELDS = [...Object.keys(FIELD_OPTIONS), ...FILE_ONLY];

const needed = "(required without --file)";

export const startOptions: Record<"start-date" | "start-time", Option> = {
  "start-date": { type: "string", help: "Date of the first run, as YYYY-MM-DD" },
  "start-time": { type: "string", help: 'Time of day of the runs in your account\'s time zone, such as "9:00 AM"' },
};

export const campaignOptions: Record<string, Option> = {
  name: { type: "string", help: `Name of the campaign ${needed}` },
  "place-id": { type: "string", help: `Place IDs of your saved locations, separated by commas ${needed}` },
  keyword: { type: "string", help: `Search terms, separated by commas; a term cannot itself contain a comma ${needed}` },
  grid: { type: "string", help: `Points along each side of the grid ${needed}`, choices: GRIDS },
  radius: { type: "string", help: `Distance from the center to the edge of the grid, 0.1 to 100 ${needed}` },
  unit: { type: "string", help: "Unit of the radius, mi unless set", choices: UNITS },
  frequency: { type: "string", help: `How often it runs ${needed}`, choices: Object.keys(REPEATS) },
  "start-date": { ...startOptions["start-date"], help: `${startOptions["start-date"].help} ${needed}` },
  "start-time": { ...startOptions["start-time"], help: `${startOptions["start-time"].help} ${needed}` },
  platforms: {
    type: "string",
    help: `Where to check, separated by commas: ${PLATFORMS.join(", ")}. "native" is each location's own map, and is used unless set`,
  },
  "keyword-type": {
    type: "string",
    help: "Check the keywords on maps only (traditional), on AI platforms only (ai), or on every platform given (both, unless set)",
    choices: KEYWORD_TYPES,
  },
  "ai-analysis": { type: "boolean", help: "Add AI Analysis to every scan" },
  file: {
    type: "string",
    help: `Read the campaign from a JSON file instead of the options above. Its names are ${FILE_FIELDS.join(", ")}. Dates are YYYY-MM-DD. ` +
      `locationSettings gives single locations their own settings: {"<place ID>": {"grid_size", "radius", "measurement", "platforms"}}`,
  },
};

export type Start = { date: string; time: string };

/** A time such as "9:00 AM", written the one way it is sent. */
function readTime(value: string, label: string): string {
  const [, hour, minute, half] = /^(0?[1-9]|1[0-2]):([0-5]\d) ?([ap]m)$/i.exec(value.trim()) ?? [];
  if (!half) throw usage(`${label} must be a time such as "9:00 AM".`);
  return `${Number(hour)}:${minute} ${half.toUpperCase()}`;
}

/** --start-date and --start-time where they are optional, but only together. */
export function readStart({ opts }: Ctx): Start | undefined {
  const [date, time] = [opts["start-date"], opts["start-time"]] as (string | undefined)[];
  if (date === undefined && time === undefined) return;
  if (date === undefined || time === undefined) throw usage("--start-date and --start-time must be given together.");
  if (!isDate(date)) throw usage("--start-date must be a date written as YYYY-MM-DD.");
  return { date, time: readTime(time, "--start-time") };
}

/** The start as if the account's time zone were UTC, in milliseconds. */
export function startAsUtc({ date, time }: Start): number {
  const [, hour, minute, half] = /^(\d+):(\d+) (AM|PM)$/.exec(time)!;
  return Date.parse(`${date}T00:00:00Z`) + (((Number(hour) % 12) + (half === "PM" ? 12 : 0)) * 60 + Number(minute)) * 60_000;
}

/** The furthest a time zone is from UTC. */
export const FURTHEST_ZONE_MS = 14 * 3_600_000;

/** When a campaign's first run starts, or its next, as far as can be told without knowing the account's time zone. */
export function describeStart(start: Start, now: number, run: "first" | "next"): { soon: boolean; text: string } {
  const ahead = startAsUtc(start) - now;
  const when = `${start.date} at ${start.time}, in your account's time zone`;
  if (ahead < -FURTHEST_ZONE_MS) return { soon: true, text: `The start time has passed (${when}), so it ${run === "first" ? "will" : "may"} run right away.` };
  if (ahead <= FURTHEST_ZONE_MS) return { soon: true, text: `The start is ${when}. That may already have come, so it may run right away.` };
  return { soon: false, text: `The ${run} run is due on ${when}.` };
}

const splitList = (value: string) => value.split(",").map((item) => item.trim()).filter(Boolean);

function readPlatforms(value: string, label: string): string[] {
  const list = [...new Set(splitList(value.toLowerCase()))];
  const wrong = list.filter((platform) => !PLATFORMS.includes(platform));
  if (wrong.length || !list.length) {
    throw usage(`${label} ${wrong.length ? `has unknown platforms: ${wrong.join(", ")}` : "names no platform"}. Use: ${PLATFORMS.join(", ")}.`);
  }
  return list;
}

function readRadius(value: string, label: string): string {
  if (!/^\d*\.?\d+$/.test(value) || Number(value) < 0.1 || Number(value) > 100) throw usage(`${label} must be a number from 0.1 to 100.`);
  return value;
}

function oneOf(value: string, choices: string[], label: string): string {
  if (!choices.includes(value)) throw usage(`${label} must be one of: ${choices.join(", ")}.`);
  return value;
}

/** Text, or a number where that is what the value means. */
function asText(value: unknown, label: string, numeric = false): string {
  if (numeric && typeof value === "number") return String(value);
  if (typeof value !== "string") throw usage(`${label} must be text.`);
  if (!value.trim()) throw usage(`${label} needs a value.`);
  return value.trim();
}

type LocationSettings = NonNullable<Params["locationSettings"]>;

/** Per-location settings, in the names the API uses. */
function readLocationSettings(value: unknown, placeIds: string[]): LocationSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw usage('"locationSettings" must be an object with a place ID for each name.');
  }
  return Object.fromEntries(
    Object.entries(value).map(([placeId, settings]) => {
      const label = `"locationSettings" for ${placeId}`;
      if (!placeIds.includes(placeId)) throw usage(`${label} is not for a place in "placeId".`);
      if (typeof settings !== "object" || settings === null || Array.isArray(settings) || !Object.keys(settings).length) {
        throw usage(`${label} must be an object with at least one of: grid_size, radius, measurement, platforms.`);
      }
      const read = Object.entries(settings).map(([name, given]): [string, string] => {
        const text = asText(given, `${label}: ${name}`, name === "grid_size" || name === "radius");
        if (name === "grid_size") return [name, oneOf(text, GRIDS, `${label}: ${name}`)];
        if (name === "radius") return [name, readRadius(text, `${label}: ${name}`)];
        if (name === "measurement") return [name, oneOf(text, UNITS, `${label}: ${name}`)];
        if (name === "platforms") return [name, readPlatforms(text, `${label}: ${name}`).join(",")];
        throw usage(`${label} has an unknown name: ${name}. Use: grid_size, radius, measurement, platforms.`);
      });
      return [placeId, Object.fromEntries(read)];
    }),
  );
}

type Email = Pick<Params, "notify" | "emailRecipients" | "emailSubject" | "emailBody">;

function readEmail(given: Record<string, unknown>): { email: Email; recipients: string[] } {
  const { notify, emailRecipients, emailSubject, emailBody } = given;
  if (notify !== undefined && typeof notify !== "boolean") throw usage('"notify" must be true or false.');
  if (!notify) {
    if ([emailRecipients, emailSubject, emailBody].some((value) => value !== undefined)) {
      throw usage('The email fields are only used with "notify": true.');
    }
    return { email: notify === undefined ? {} : { notify }, recipients: [] };
  }
  if (emailRecipients === undefined || emailSubject === undefined) throw usage('"notify" also needs "emailRecipients" and "emailSubject".');
  const recipients = splitList(asText(emailRecipients, '"emailRecipients"'));
  const wrong = recipients.filter((address) => !/^[^\s@]+@[^\s@]+$/.test(address));
  if (wrong.length || !recipients.length) throw usage(`"emailRecipients" must be email addresses separated by commas${wrong.length ? `, unlike: ${wrong.join(", ")}` : ""}.`);
  return {
    recipients,
    email: {
      notify,
      emailRecipients: recipients.join(","),
      emailSubject: asText(emailSubject, '"emailSubject"'),
      ...(emailBody !== undefined && { emailBody: asText(emailBody, '"emailBody"') }),
    },
  };
}

export type Campaign = {
  params: Params;
  cost: CampaignInput;
  start: Start;
  /** How often it repeats, unless it runs once. */
  repeats?: string;
  /** Who is emailed about its runs. */
  recipients: string[];
};

/** Reads a campaign from the options or from --file, and checks all of it before anything is sent. */
export async function readCampaign({ opts }: Ctx): Promise<Campaign> {
  const file = opts.file as string | undefined;
  const used = Object.values(FIELD_OPTIONS).filter((option) => opts[option] !== undefined);
  if (file !== undefined && used.length) throw usage(`--file cannot be combined with ${used.map((option) => `--${option}`).join(", ")}.`);
  const given =
    file !== undefined
      ? await readFileFields(file, FILE_FIELDS)
      : Object.fromEntries(Object.entries(FIELD_OPTIONS).map(([field, option]) => [field, opts[option]]));

  const label = (field: string) => (file === undefined ? `--${FIELD_OPTIONS[field]}` : `"${field}" in --file`);
  const optional = (field: string, numeric?: boolean) =>
    given[field] === undefined ? undefined : asText(given[field], label(field), numeric);
  const required = (field: string, numeric?: boolean): string => {
    const value = optional(field, numeric);
    if (value === undefined) throw usage(`${label(field)} is required.`);
    return value;
  };

  const name = required("name");
  const placeIds = [...new Set(splitList(required("placeId")))].map(requirePlaceId);
  if (!placeIds.length) throw usage(`${label("placeId")} needs a place ID.`);
  // Keywords that differ only in the case of A to Z are one keyword to the API.
  const keywords = [
    ...splitList(required("keyword"))
      .reduce((seen, keyword) => {
        const same = keyword.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
        return seen.has(same) ? seen : seen.set(same, keyword);
      }, new Map<string, string>())
      .values(),
  ];
  if (!keywords.length) throw usage(`${label("keyword")} needs a keyword.`);
  const gridSize = oneOf(required("gridSize", true), GRIDS, label("gridSize"));
  const radius = readRadius(required("radius", true), label("radius"));
  const measurement = oneOf(optional("measurement") ?? "mi", UNITS, label("measurement"));
  const frequency = oneOf(required("frequency"), Object.keys(REPEATS), label("frequency"));
  const date = required("startDate");
  if (!isDate(date)) throw usage(`${label("startDate")} must be a date written as YYYY-MM-DD.`);
  const start = { date, time: readTime(required("startTime"), label("startTime")) };
  const platformText = optional("platforms");
  const platforms = platformText === undefined ? undefined : readPlatforms(platformText, label("platforms"));
  const typeText = optional("keywordType");
  const keywordType = typeText === undefined ? undefined : (oneOf(typeText, KEYWORD_TYPES, label("keywordType")) as KeywordType);
  const ai = given.aiAnalysis;
  if (ai !== undefined && typeof ai !== "boolean") throw usage(`${label("aiAnalysis")} must be true or false.`);
  const locationSettings = given.locationSettings === undefined ? undefined : readLocationSettings(given.locationSettings, placeIds);
  const { email, recipients } = readEmail(given);

  const locations = Object.fromEntries(
    Object.entries(locationSettings ?? {}).map(([placeId, own]) => [
      placeId,
      { ...(own.grid_size && { grid: Number(own.grid_size) }), ...(own.platforms && { platforms: own.platforms.split(",") }) },
    ]),
  );
  const idle = placeIds.find((placeId) => !platformScans(locations[placeId]?.platforms ?? platforms, keywordType).count);
  if (idle !== undefined) {
    throw usage(
      `${label("keywordType")} "${keywordType}" leaves no platform to check for ${idle}. Maps are ${MAP_PLATFORMS.join(", ")}; ` +
        `AI platforms are ${AI_PLATFORMS.join(", ")}.`,
    );
  }

  return {
    params: {
      name,
      measurement: measurement as Params["measurement"],
      gridSize,
      radius,
      frequency: frequency as Params["frequency"],
      placeId: placeIds.join(","),
      keyword: keywords.join(","),
      startDate: monthFirst(date)!,
      startTime: start.time,
      platforms: platforms?.join(","),
      keywordType,
      locationSettings: locationSettings && Object.keys(locationSettings).length ? locationSettings : undefined,
      aiAnalysis: ai,
      ...email,
    },
    cost: { placeIds, keywords, grid: Number(gridSize), platforms, keywordType, ai, locations },
    start,
    repeats: REPEATS[frequency],
    recipients,
  };
}
