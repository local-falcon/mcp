import {
  fetchLocalFalconAutoScans,
  fetchLocalFalconCompetitorReport,
  fetchLocalFalconCompetitorReports,
  fetchLocalFalconKeywordReport,
  fetchLocalFalconKeywordReports,
  fetchLocalFalconLocationReport,
  fetchLocalFalconLocationReports,
  fetchLocalFalconReport,
  fetchLocalFalconReports,
  fetchLocalFalconReviewsAnalysisReport,
  fetchLocalFalconReviewsAnalysisReports,
  fetchLocalFalconTrendReport,
  fetchLocalFalconTrendReports,
} from "../../../../localfalcon.js";
import { requireKey } from "../api.js";
import type { Command, Ctx, Option } from "../commands.js";
import { getApiKey } from "../config.js";
import { CliError, EXIT } from "../errors.js";
import * as fields from "../fields.js";
import { emit } from "../output.js";
import { mapView, withoutGrid } from "../rankMap.js";
import { parseDuration, printAndFail, stillRunning, timeoutOption, waitForReports, withInterrupt } from "../wait.js";
import { chosenFields, dateOption, fieldOptions, getCommand, listCommand, monthFirst, readOne, reportKey, requirePlaceId, stillProcessing, stopIfUnfinished, textOption, usage } from "./shared.js";

const menu = "Reports";

type Filters = { placeId?: string; keyword?: string; campaign?: string; platform?: string; start?: string; end?: string };

type ReportType = {
  /** The list filters this type supports, by option name. */
  filters: string[];
  columns: string[];
  list(key: string, limit: string, token: string | undefined, f: Filters): Promise<unknown>;
  summary: string;
  /** With no field mask, everything the API has. */
  get(key: string, report: string, mask?: string): Promise<unknown>;
};

const TYPES: Record<string, ReportType> = {
  scan: {
    filters: ["place-id", "keyword", "campaign", "platform", "start", "end"],
    columns: ["report_key", "date", "platform", "keyword", "location.name", "arp", "solv"],
    list: (key, limit, token, f) =>
      fetchLocalFalconReports(key, limit, token, monthFirst(f.start), monthFirst(f.end), f.placeId, f.keyword, undefined, f.campaign, f.platform),
    summary: fields.REPORT_SUMMARY_FIELDMASK,
    // Grid points are dropped from a reply with no mask unless the last argument is set.
    get: (key, report, mask) => fetchLocalFalconReport(key, report, mask, mask === undefined),
  },
  trend: {
    filters: ["place-id", "keyword", "platform", "start", "end"],
    columns: ["report_key", "last_date", "keyword", "location.name", "scan_count", "arp", "solv"],
    list: (key, limit, token, f) =>
      fetchLocalFalconTrendReports(key, limit, token, f.placeId, f.keyword, monthFirst(f.start), monthFirst(f.end), f.platform),
    summary: fields.TREND_SUMMARY_FIELDMASK,
    get: fetchLocalFalconTrendReport,
  },
  competitor: {
    filters: ["place-id", "keyword", "start", "end"],
    columns: ["report_key", "date", "keyword", "location.name", "grid_size"],
    list: (key, limit, token, f) =>
      fetchLocalFalconCompetitorReports(key, limit, f.start, f.end, f.placeId, f.keyword, undefined, token),
    summary: fields.COMPETITOR_SUMMARY_FIELDMASK,
    // Grid points are dropped unless the mask names them; "*" keeps every other field.
    get: (key, report, mask) => fetchLocalFalconCompetitorReport(key, report, mask ?? "*,data_points"),
  },
  keyword: {
    filters: ["keyword", "start", "end"],
    columns: ["report_key", "last_date", "keyword", "location_count", "avg_arp", "avg_solv"],
    list: (key, limit, token, f) =>
      fetchLocalFalconKeywordReports(key, limit, token, f.keyword, monthFirst(f.start), monthFirst(f.end)),
    summary: fields.KEYWORD_SUMMARY_FIELDMASK,
    get: fetchLocalFalconKeywordReport,
  },
  location: {
    filters: ["place-id", "keyword", "start", "end"],
    columns: ["report_key", "last_date", "location.name", "avg_arp", "avg_solv"],
    list: (key, limit, token, f) =>
      fetchLocalFalconLocationReports(key, limit, f.placeId, f.keyword, monthFirst(f.start), monthFirst(f.end), token),
    summary: fields.LOCATION_SUMMARY_FIELDMASK,
    get: fetchLocalFalconLocationReport,
  },
};

const typeOption: Option = { type: "string", help: "Type of report", choices: Object.keys(TYPES), default: "scan" };

/** The shared client rebuilds a trend report with only these fields. */
const TREND_KEPT = new Set([
  "id", "last_date", "keyword", "location", "ai_analysis", "lat", "lng", "grid_size", "radius",
  "measurement", "scan_count", "points", "pdf", "locations", "scans",
]);
const TREND_LIST = '"localfalcon reports list --type trend"';

/** Asking for a field that would be dropped is refused rather than answered without it. */
function checkTrendFields(chosen: string): void {
  const dropped = chosen.split(",").map((f) => f.trim()).filter((f) => f && !TREND_KEPT.has(f.split(".")[0]));
  if (dropped.length) {
    throw usage(`--fields for a trend report cannot include ${dropped.join(", ")}. ${TREND_LIST} has the ranking figures.`);
  }
}

const listFilters: Record<string, Option> = {
  "place-id": { type: "string", help: "Only this place ID; not for keyword reports" },
  keyword: { type: "string", help: "Only keywords like this" },
  campaign: { type: "string", help: "Only this campaign key, for scan reports" },
  platform: {
    type: "string",
    help: "Only this platform, for scan and trend reports",
    choices: ["google", "apple", "gaio", "chatgpt", "gemini", "grok", "aimode"],
  },
  start: { type: "string", help: "From this date, as YYYY-MM-DD" },
  end: { type: "string", help: "To this date, as YYYY-MM-DD" },
};

// The columns depend on --type, so there is a list command for each type and one that picks.
const listByType = Object.fromEntries(
  Object.entries(TYPES).map(([name, type]) => [
    name,
    listCommand({
      path: ["reports", "list"],
      summary: "List your reports",
      options: { type: typeOption, ...listFilters },
      examples: [
        "localfalcon reports list --keyword pizza --start 2026-01-01",
        "localfalcon reports list --type trend --place-id ChIJexample123abc456",
      ],
      menu,
      columns: type.columns,
      text: ["keyword", "location.name"],
      items: "reports",
      load(ctx) {
        const other = Object.keys(listFilters).find((o) => ctx.opts[o] !== undefined && !type.filters.includes(o));
        if (other) throw usage(`--${other} does not apply to --type ${name} reports.`);
        const placeId = textOption(ctx, "place-id");
        const campaign = textOption(ctx, "campaign");
        const filters: Filters = {
          placeId: placeId && requirePlaceId(placeId),
          keyword: textOption(ctx, "keyword"),
          campaign: campaign && requireKey(campaign, "campaign key"),
          platform: ctx.opts.platform as string | undefined,
          start: dateOption(ctx, "start"),
          end: dateOption(ctx, "end"),
        };
        return (key, size, token) => type.list(key, String(size), token, filters);
      },
    }),
  ]),
);

const reportsList: Command = { ...listByType.scan, run: (ctx) => listByType[ctx.opts.type as string].run(ctx) };

/** The map is a view of one scan report's table, so anything else asked for alongside it is refused. */
function checkMap({ io, opts }: Ctx, type: string): void {
  if (type !== "scan") throw usage(`--map is for a scan report, so it cannot be used with --type ${type}.`);
  if (opts.fields !== undefined || opts.full) throw usage("--map cannot be combined with --fields or --full.");
  const format = opts.json ? "json" : (opts.format ?? (io.stdoutTty && opts.out === undefined ? "table" : "json"));
  if (format !== "table") {
    throw usage(`--map cannot be shown as ${String(format).toUpperCase()}. In a pipe or with --out, add --format table.`);
  }
}

const reportsGet: Command = {
  path: ["reports", "get"],
  summary: "Show one report",
  args: "<key>",
  options: {
    type: {
      ...typeOption,
      help: `Type of report. For a trend report, --full or --fields scans shows each scan, and ${TREND_LIST} has the ranking figures`,
    },
    ...fieldOptions(),
    map: { type: "boolean", help: "Show a scan report as a map of the rank at each grid point" },
  },
  examples: [
    "localfalcon reports get 1a2b3c4d5e6f7a8",
    "localfalcon reports get 1a2b3c4d5e6f7a8 --map",
    "localfalcon reports get 1a2b3c4d5e6f7a8 --type competitor --fields keyword,businesses.*.name",
  ],
  menu,
  async run(ctx) {
    const name = ctx.opts.type as string;
    const type = TYPES[name];
    const report = reportKey(ctx);
    if (ctx.opts.map) checkMap(ctx, name);
    const mask = chosenFields(ctx, ctx.opts.map ? fields.MAP_FIELDMASK : type.summary);
    if (ctx.opts.fields !== undefined && name === "trend") checkTrendFields(mask!);

    const data = await readOne(ctx, (key) => type.get(key, report, mask));
    if (data._mcp_status === "processing") await stillProcessing(ctx, report, "processing");
    if (name !== "scan") await stopIfUnfinished(ctx, report, data);
    if (ctx.opts.map) return emit({ ...ctx, draw: mapView(ctx, data) }, withoutGrid(data));
    // The shared client's trend report does not carry its key.
    await emit(ctx, name === "trend" ? { report_key: report, ...data } : data);
  },
};

const reportsWait: Command = {
  path: ["reports", "wait"],
  summary: "Wait for scan reports to finish and show them",
  args: "<key> [<key>...]",
  note: "One key gives that report. Several keys give a list, in the same order.",
  options: { timeout: timeoutOption },
  examples: ["localfalcon reports wait 1a2b3c4d5e6f7a8", "localfalcon reports wait 1a2b3c4d5e6f7a8 9f8e7d6c5b4a321 --timeout 30m"],
  menu,
  async run(ctx) {
    if (!ctx.args.length) throw usage("Give a report key.");
    const keys = [...new Set(ctx.args.map((key) => requireKey(key, "report key")))];
    const timeoutMs = parseDuration(ctx.opts.timeout as string);
    const { key: apiKey } = getApiKey(ctx.io);
    const { waited, failure } = await withInterrupt((interrupt) =>
      waitForReports(ctx.io, apiKey, keys, { timeoutMs, interrupt, giveUpMissing: true }),
    );

    const results = waited.map(({ key, report, missing, problem }) => {
      if (report) return report;
      if (missing) return { report_key: key, status: "not_found" };
      return { report_key: key, ...(problem === undefined ? { status: "processing" } : { status: "unreadable", error: problem }) };
    });
    const data = keys.length === 1 ? results[0] : results;
    if (failure) {
      if (!waited.some((w) => w.report)) throw failure;
      return printAndFail(ctx, data, failure);
    }
    const problems = waited.filter((w) => w.missing || w.problem !== undefined).map((w) =>
      w.missing ? `Report ${w.key} was not found. Check the key.` : `Report ${w.key} could not be read. ${w.problem}`,
    );
    const running = waited.filter((w) => !w.report && !w.missing && w.problem === undefined).map((w) => w.key);
    if (running.length) {
      const { message, exit } = stillRunning(running);
      return printAndFail(ctx, data, new CliError([...problems, message].join("\n"), exit));
    }
    if (problems.length === keys.length) throw new CliError(problems.join("\n"), EXIT.apiFailure);
    if (problems.length) return printAndFail(ctx, data, new CliError(problems.join("\n"), EXIT.partlyDone));
    await emit(ctx, data);
  },
};

export const reportCommands: Command[] = [
  reportsList,
  reportsGet,
  reportsWait,
  listCommand({
    path: ["reviews-analysis", "list"],
    summary: "List your reviews analysis reports",
    examples: ["localfalcon reviews-analysis list"],
    menu,
    columns: ["report_key", "reviews_key", "name", "review_date", "frequency"],
    text: ["name"],
    items: "reports",
    load: () => (key, size, token) =>
      fetchLocalFalconReviewsAnalysisReports(key, undefined, undefined, undefined, size, token),
  }),
  getCommand({
    path: ["reviews-analysis", "get"],
    summary: "Show one reviews analysis report",
    args: "<key>",
    examples: ["localfalcon reviews-analysis get 1a2b3c4d5e6f7a8"],
    menu,
    fields: {},
    report: (ctx) => ctx.args[0],
    load(ctx) {
      const report = reportKey(ctx);
      return (key, mask) => fetchLocalFalconReviewsAnalysisReport(key, report, mask);
    },
  }),
  listCommand({
    path: ["autoscans", "list"],
    summary: "List your scheduled scans",
    examples: ["localfalcon autoscans list"],
    menu,
    columns: ["autoscan_key", "keyword", "location.name", "frequency", "status", "next_run_date"],
    text: ["keyword", "location.name"],
    items: "autoscans",
    load: () => (key, size, token) =>
      fetchLocalFalconAutoScans(key, token, undefined, undefined, undefined, undefined, undefined, undefined, undefined, String(size)),
  }),
];
