import { runLocalFalconScan } from "../../../../localfalcon.js";
import { callApi } from "../api.js";
import type { Command, Ctx, Io, Option } from "../commands.js";
import { getApiKey } from "../config.js";
import { approvalOptions, approve, emitSent, maxCredits, nothingSent, scanCost, sendApproved } from "../credits.js";
import { CliError, EXIT } from "../errors.js";
import { MAP_FIELDMASK } from "../fields.js";
import { emit, safeText } from "../output.js";
import { personPresent } from "../person.js";
import { mapView, withoutGrid } from "../rankMap.js";
import { searchSavedPlaces } from "../savedPlaces.js";
import { neededCommand, suggestion } from "../shell.js";
import { parseDuration, printAndFail, stillRunning, timeoutOption, waitForReports, withInterrupt, type Interrupt } from "../wait.js";
import { coordinate, degrees } from "./locations.js";
import { dataOf, pageOf, requirePlaceId, textOption, usage } from "./shared.js";

const menu = "Scans";
const credits = "1 for each grid point (81 for a 9x9 grid), and about 25 more with --ai-analysis";

const PAGE_SIZE = "100";

/** `scan estimate` takes the same options as `scan run`, but only needs the ones that set the cost. */
const scanOptions = (required: boolean): Record<string, Option> => ({
  "place-id": { type: "string", help: "Place ID of the business, one of your saved locations", required },
  keyword: { type: "string", help: "Search term to check", required },
  grid: { type: "string", help: "Points along each side of the grid", choices: ["3", "5", "7", "9", "11", "13", "15"], required: true },
  radius: { type: "string", help: "Distance from the center to the edge of the grid, 0.1 to 100", required },
  unit: { type: "string", help: "Unit of the radius", choices: ["mi", "km"], default: "mi" },
  platform: {
    type: "string",
    help: "Where to check",
    choices: ["google", "apple", "gaio", "aimode", "chatgpt", "gemini"],
    default: "google",
  },
  lat: { type: "string", help: "Latitude of the center; the saved location's unless set" },
  lng: { type: "string", help: "Longitude of the center; the saved location's unless set" },
  "ai-analysis": { type: "boolean", help: "Add AI Analysis to the report" },
  ...approvalOptions,
  wait: { type: "boolean", help: "Wait for the scan to finish and print its report" },
  timeout: { ...timeoutOption, help: `With --wait: ${timeoutOption.help[0].toLowerCase()}${timeoutOption.help.slice(1)}` },
});

type Coordinates = { lat: string; lng: string };

/** Checks every option, given or not, before anything is sent. */
function readOptions(ctx: Ctx) {
  const placeId = textOption(ctx, "place-id");
  if (placeId !== undefined) requirePlaceId(placeId);
  const radius = textOption(ctx, "radius");
  if (radius !== undefined && !(/^\d*\.?\d+$/.test(radius) && Number(radius) >= 0.1 && Number(radius) <= 100)) {
    throw usage("--radius must be a number from 0.1 to 100.");
  }
  const lat = coordinate(ctx, "lat", 90);
  const lng = coordinate(ctx, "lng", 180);
  if ((lat === undefined) !== (lng === undefined)) throw usage("--lat and --lng must be given together.");
  maxCredits(ctx);
  return {
    placeId,
    keyword: textOption(ctx, "keyword"),
    grid: Number(ctx.opts.grid),
    radius,
    unit: ctx.opts.unit as string,
    platform: ctx.opts.platform as string,
    center: lat === undefined || lng === undefined ? undefined : { lat, lng },
    ai: ctx.opts["ai-analysis"] === true,
    timeoutMs: parseDuration(ctx.opts.timeout as string),
  };
}

/** The coordinates of a saved location. Missing ones are empty, or zero. */
function coordinatesOf(location: { lat?: unknown; lng?: unknown }): Coordinates | undefined {
  const [lat, lng] = [location.lat, location.lng].map((value) =>
    typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : NaN,
  );
  if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180) || (lat === 0 && lng === 0)) return undefined;
  return { lat: degrees(lat), lng: degrees(lng) };
}

/** Looks a place up in the saved locations. The entry for the scan's own map is preferred. */
async function savedCoordinates(io: Io, key: string, placeId: string, platform: string): Promise<Coordinates> {
  const map = platform === "apple" ? "apple" : "google";
  const seen = new Set<string>();
  let other: Coordinates | undefined;
  let token: string | undefined;
  do {
    const reply = await callApi(io, () => searchSavedPlaces(key, { placeId }, PAGE_SIZE, token));
    const { items, next } = pageOf(dataOf(io, reply), "locations");
    for (const location of items) {
      const found = location?.place_id === placeId ? coordinatesOf(location) : undefined;
      if (found && location.platform === map) return found;
      other ??= found;
    }
    if (next && seen.has(next)) {
      throw new CliError("Local Falcon repeated a page of your saved locations. Give --lat and --lng instead. Nothing was sent.", EXIT.apiFailure);
    }
    if (next) seen.add(next);
    token = next;
  } while (token);
  if (other) return other;
  throw usage(
    "That place ID is not among your saved locations with its coordinates. If it is already saved, give --lat and --lng. " +
      `If not, save it with: ${neededCommand("locations add", "this place ID", [placeId])}`,
  );
}

/** The key in the reply to an accepted scan, and whether the reply already carries the report. */
function readAccepted(reply: any): { report: string; complete: boolean } {
  // A reply that the scan is running has its key at the top. A finished one has the report in `data`,
  // where a key alone means that the report is not ready.
  if (reply.report_key) return { report: String(reply.report_key), complete: false };
  const { report_key, status, ...rest } = reply.data;
  return { report: String(report_key), complete: status !== "pending" && status !== "processing" && Object.keys(rest).length > 0 };
}

const CHECK_NOTE =
  "A running scan does not appear in that list until it finishes, which can take several minutes, so an empty list " +
  'does not mean that the scan was not sent. Also compare your balance with "localfalcon account".';

async function runScan(ctx: Ctx, interrupt: Interrupt): Promise<void> {
  const { io, opts } = ctx;
  const o = readOptions(ctx);
  const placeId = o.placeId!;
  const keyword = o.keyword!;
  const { key } = getApiKey(io);
  const center = o.center ?? (await interrupt.race(() => savedCoordinates(io, key, placeId, o.platform), nothingSent));
  const cost = scanCost(o.grid, o.ai);
  await approve(ctx, key, cost, "This scan", interrupt);

  // The only place a scan is sent. From here on, no failure may read as "nothing happened".
  const what = "The scan";
  const check = suggestion("reports list", "--place-id", placeId);
  const reply = await sendApproved(
    io,
    interrupt,
    what,
    check,
    () => runLocalFalconScan(key, placeId, keyword, center.lat, center.lng, String(o.grid), o.radius!, o.unit, o.platform, o.ai),
    { expectsReportKey: true, note: CHECK_NOTE },
  );
  const { report, complete } = readAccepted(reply);

  // The key goes to stderr first, because writing to stdout can fail after this command has ended.
  io.wentThrough(what);
  // Someone who watches it finish does not need the warning. A script or an agent does, and so does whoever has to come back for the result.
  const watched = opts.wait === true && personPresent(io) && !interrupt.pressed;
  const accepted = `Scan accepted. Report key: ${safeText(report)}.${watched ? "" : " Do not run it again."}\n`;
  io.err(opts.wait || interrupt.pressed ? accepted : `${accepted}See the report with: ${neededCommand("reports wait", "the report key", [report])}\n`);

  const unfinished = { report_key: report, status: "processing" };
  if (interrupt.pressed) return printAndFail(ctx, unfinished, stillRunning([report]));
  if (!opts.wait) {
    return emitSent(ctx, interrupt, what, {
      report_key: report,
      status: complete ? "complete" : "processing",
      place_id: placeId,
      keyword,
      grid_size: o.grid,
      platform: o.platform,
      credits: cost.credits,
      ...(cost.approximate && { approximate: true }),
    });
  }

  // Someone at a terminal who has not chosen a format is shown the map.
  const drawn = io.stdoutTty && !opts.json && !opts.format && !opts.out;
  if (drawn && io.stderrTty) io.err("\n");
  const { waited, failure } = await waitForReports(io, key, [report], {
    timeoutMs: o.timeoutMs,
    interrupt,
    label: "Scanning",
    ...(drawn && { fieldmask: MAP_FIELDMASK }),
  });
  const found = waited[0].report;
  if (found) {
    if (!drawn) return emitSent(ctx, interrupt, what, found);
    return emitSent({ ...ctx, draw: mapView(ctx, found) }, interrupt, what, withoutGrid(found));
  }
  const running = stillRunning([report]);
  return printAndFail(ctx, unfinished, failure ? new CliError(`${failure.message}\n${running.message}`, failure.exit) : running);
}

const runCommand: Command = {
  path: ["scan", "run"],
  summary: "Run a scan of a business and keyword",
  options: scanOptions(true),
  examples: [
    "localfalcon scan run --place-id ChIJexample123abc456 --keyword pizza --grid 9 --radius 2",
    'localfalcon scan run --place-id ChIJexample123abc456 --keyword "pizza near me" --grid 7 --radius 3 --unit km --max-credits 50 --wait',
  ],
  credits,
  menu,
  run: (ctx) => withInterrupt((interrupt) => runScan(ctx, interrupt)),
};

const estimateCommand: Command = {
  path: ["scan", "estimate"],
  summary: "Show what a scan would cost, without running it",
  options: scanOptions(false),
  examples: ["localfalcon scan estimate --grid 9", "localfalcon scan estimate --grid 9 --ai-analysis"],
  menu,
  async run(ctx) {
    const { grid, ai } = readOptions(ctx);
    const cost = scanCost(grid, ai);
    const row = { credits: cost.credits, approximate: cost.approximate === true, grid_size: grid, ai_analysis: ai };
    await emit(ctx, row, { rows: [row], columns: Object.keys(row) });
  },
};

export const scanCommands: Command[] = [runCommand, estimateCommand];
