import { readFile } from "node:fs/promises";
import { unwrapWithWarnings } from "../../../../localfalcon.js";
import { callApi, requireKey } from "../api.js";
import type { Command, Ctx, Io, Option } from "../commands.js";
import { getApiKey } from "../config.js";
import { CliError, EXIT } from "../errors.js";
import { emit, safeText } from "../output.js";

const DEFAULT_LIMIT = 25;
const PAGE_SIZE = 100;

export const usage = (message: string) => new CliError(message, EXIT.usage);
const unreadable = (what: string) => new CliError(`Local Falcon sent ${what} that could not be read.`, EXIT.apiFailure);

/** The text of an option, if it was given. An empty value would be dropped rather than applied. */
export function textOption({ opts }: Ctx, name: string): string | undefined {
  const value = opts[name] as string | undefined;
  if (value !== undefined && !value.trim()) throw usage(`--${name} needs a value.`);
  return value;
}

/** The object in a JSON file, checked for names only. */
export async function readFileFields(path: string, names: string[]): Promise<Record<string, unknown>> {
  let data: unknown;
  try {
    data = JSON.parse((await readFile(path, "utf8")).replace(/^\ufeff/, ""));
  } catch (error) {
    throw usage(error instanceof SyntaxError ? `--file is not valid JSON: ${path}` : `Could not read --file: ${(error as Error).message}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw usage("--file must contain one JSON object.");
  const unknown = Object.keys(data).filter((name) => !names.includes(name));
  if (unknown.length) throw usage(`--file has unknown names: ${unknown.join(", ")}. Use: ${names.join(", ")}.`);
  return data as Record<string, unknown>;
}

/** Whether a text is a day that exists, written as YYYY-MM-DD. */
export function isDate(value: string): boolean {
  // Date moves a day past the end of its month into the next one, so the result is compared.
  const date = new Date(`${value}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

/** A date option, which must be a day that exists. */
export function dateOption(ctx: Ctx, name: string): string | undefined {
  const value = ctx.opts[name] as string | undefined;
  if (value === undefined) return;
  if (!isDate(value)) throw usage(`--${name} must be a date written as YYYY-MM-DD.`);
  return value;
}

/** Several endpoints take their dates as MM/DD/YYYY. */
export const monthFirst = (date?: string) => date?.replace(/^(\d+)-(\d+)-(\d+)$/, "$2/$3/$1");

/** Place IDs vary too much to check closely. Whatever puts one in a URL path must encode it. */
export function requirePlaceId(value: string): string {
  if (!value || value.length > 512 || /[\s\u0000-\u001f\u007f-\u009f]/.test(value)) {
    throw usage("Not a valid place ID. It has no spaces and at most 512 characters.");
  }
  return value;
}

export function oneArgument({ args }: Ctx, noun: string): string {
  if (!args.length) throw usage(`Give a ${noun}.`);
  if (args.length > 1) throw usage(`Only one ${noun} at a time is supported.`);
  return args[0];
}

export const reportKey = (ctx: Ctx) => requireKey(oneArgument(ctx, "report key"), "report key");

/**
 * The data of a reply. Some shared functions return the API's wrapper and some have already
 * removed it. Warnings about fields go to stderr when the user chose the fields. The summaries ask
 * for fields that only some reports have, so without that a warning means nothing.
 */
export function dataOf(io: Io, reply: unknown, chosen = false): any {
  const wrapped = typeof reply === "object" && reply !== null && "data" in reply && ("success" in reply || "code" in reply);
  const data = wrapped ? unwrapWithWarnings(reply) : reply;
  if (typeof data !== "object" || data === null || !("_warnings" in data)) return data;
  const { _warnings, ...rest } = data as { _warnings: string[] };
  if (chosen) for (const warning of _warnings) io.err(`${safeText(String(warning))}\n`);
  return rest;
}

/** One page of a list: the array under `key`, and the token for the next page. */
export function pageOf(data: any, key: string): Page {
  const items = data?.[key];
  if (!Array.isArray(items)) throw unreadable("a list reply");
  return { items, next: data.next_token ? String(data.next_token) : undefined };
}

export type Page = { items: any[]; next?: string };

/**
 * Collects pages until there are `limit` items, or with no limit until the last page.
 * It fails rather than return part of what was asked for.
 */
export async function listAll(
  fetchPage: (token?: string) => Promise<Page>,
  limit?: number,
  onMore?: () => void,
): Promise<any[]> {
  const items: any[] = [];
  const seen = new Set<string>();
  let token: string | undefined;
  for (;;) {
    let page: Page;
    try {
      page = await fetchPage(token);
    } catch (error) {
      if (!token) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new CliError(`${message}\nNothing was printed, because the list is incomplete.`, EXIT.apiFailure);
    }
    items.push(...page.items);
    if (limit !== undefined && items.length >= limit) {
      if (items.length > limit || page.next) onMore?.();
      return items.slice(0, limit);
    }
    if (!page.next) return items;
    if (seen.has(page.next)) {
      throw new CliError("Local Falcon repeated a page, so the list may be incomplete. Nothing was printed.", EXIT.apiFailure);
    }
    seen.add(page.next);
    token = page.next;
  }
}

const pageOptions: Record<string, Option> = {
  limit: { type: "string", help: `Most results to return (${DEFAULT_LIMIT} unless set)` },
  all: { type: "boolean", help: "Return every result" },
};

/** The number of results wanted, or undefined for all of them. */
function wanted({ opts }: Ctx): number | undefined {
  const { limit, all } = opts;
  if (all && limit !== undefined) throw usage("--limit cannot be combined with --all.");
  if (all) return;
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!/^\d+$/.test(String(limit)) || Number(limit) < 1) throw usage("--limit must be a whole number from 1.");
  return Number(limit);
}

/** A value inside an item, named by a path such as "location.name". */
const at = (item: unknown, path: string) => path.split(".").reduce((value: any, key) => value?.[key], item);

/** The named fields of an item, as far as it has them. A name can be a path. */
export function pick(item: unknown, names: string[]): object {
  const picked: Record<string, any> = {};
  for (const name of names) {
    const value = at(item, name);
    if (value === undefined) continue;
    const path = name.split(".");
    const last = path.pop()!;
    path.reduce((inside, key) => (inside[key] ??= {}), picked)[last] = value;
  }
  return picked;
}

export type ListSpec = Omit<Command, "options" | "list" | "run"> & {
  options?: Record<string, Option>;
  /** What the table and CSV show. JSON keeps each item whole, unless `kept` says otherwise. */
  columns: string[];
  /** The columns of free text, which a table on a terminal may cut. */
  text?: string[];
  /** Where the items are in the reply's data. */
  items: string | ((data: any) => Page);
  /** An item as the table and CSV show it, where that is not as it is. */
  shown?(item: any): object;
  /** What JSON has of an item. */
  kept?(ctx: Ctx, item: any): object;
  /** The page sizes the endpoint accepts. */
  pageSize?: { min?: number; max?: number };
  /** Checks the command line, and returns how to ask for one page. */
  load(ctx: Ctx): (key: string, size: number, token?: string) => Promise<unknown>;
};

export function listCommand(spec: ListSpec): Command {
  const { columns, text, items, shown = (item) => item, kept, pageSize = {}, load, options = {}, ...command } = spec;
  return {
    ...command,
    list: true,
    options: { ...options, ...pageOptions },
    async run(ctx) {
      const limit = wanted(ctx);
      const fetch = load(ctx);
      const { key } = getApiKey(ctx.io);
      const { min = 1, max = PAGE_SIZE } = pageSize;
      // Every page of one list is asked for with the same size.
      const size = Math.max(min, Math.min(limit ?? max, max));
      const found = await listAll(
        async (token) => {
          const data = dataOf(ctx.io, await callApi(ctx.io, () => fetch(key, size, token)));
          return typeof items === "string" ? pageOf(data, items) : items(data);
        },
        limit,
        () => ctx.io.err("More results are available. Use --limit <n> or --all.\n"),
      );
      const rows = found.map(shown).map((item) => Object.fromEntries(columns.map((column) => [column, at(item, column)])));
      await emit(ctx, kept ? found.map((item) => kept(ctx, item)) : found, { rows, columns, text });
    },
  };
}

/** Prints the key and status of a report that is not ready, and ends with the exit code for that. */
export async function stillProcessing(ctx: Ctx, report: string, status: string): Promise<never> {
  await emit(ctx, { report_key: report, status });
  throw new CliError("The report is still processing. Run this command again in a minute.", EXIT.stillProcessing);
}

/** For replies that say in their own data that they are not ready. A reviews analysis says it in the report inside. */
export async function stopIfUnfinished(ctx: Ctx, report: string, data: { status?: unknown; report?: { status?: unknown } | null }): Promise<void> {
  const status = data.report?.status ?? data.status;
  if (status === "processing" || status === "pending") await stillProcessing(ctx, report, status);
}

/** For a read that can be asked for some fields only. */
export const fieldOptions = (summary = true): Record<"fields" | "full", Option> => ({
  fields: { type: "string", help: `Comma-separated fields to return instead of ${summary ? "the summary" : "everything"}` },
  full: { type: "boolean", help: `Return everything, ${summary ? "which can be very large" : "as it does without --fields"}` },
});

/** The fields to ask for, or undefined for all of them. */
export function chosenFields(ctx: Ctx, summary?: string): string | undefined {
  const chosen = textOption(ctx, "fields");
  if (chosen !== undefined && ctx.opts.full) throw usage("--fields cannot be combined with --full.");
  return ctx.opts.full ? undefined : (chosen ?? summary);
}

export type GetSpec = Omit<Command, "options" | "run"> & {
  options?: Record<string, Option>;
  /** Adds --fields and --full. `summary` is what is asked for without them, everything if it is missing. */
  fields?: { summary?: string };
  /** The key asked for, when what is read is a report that may not be ready. */
  report?: (ctx: Ctx) => string;
  load(ctx: Ctx): (key: string, fields?: string) => Promise<unknown>;
};

const isEmpty = (data: unknown) =>
  typeof data !== "object" || data === null || Object.values(data).every((value) => value === undefined);

/** A reply with none of the fields that were asked for, once the warnings about them have been taken out. */
const hasNoField = (data: any) => Object.keys(data).length === 1 && Array.isArray(data.items) && !data.items.length;

/** Reads one thing. An empty reply is a failure. */
export async function readOne(ctx: Ctx, fetch: (key: string) => Promise<unknown>): Promise<any> {
  const { key } = getApiKey(ctx.io);
  const data = dataOf(ctx.io, await callApi(ctx.io, () => fetch(key)), ctx.opts.fields !== undefined);
  if (isEmpty(data)) throw unreadable("a reply");
  if (hasNoField(data)) {
    const chosen = ctx.opts.fields as string | undefined;
    if (chosen === undefined) throw unreadable("a reply");
    throw usage(`--fields has only unknown fields: ${chosen.split(",").map((name) => name.trim()).filter(Boolean).join(", ")}.`);
  }
  return data;
}

export function getCommand({ load, report, fields, options = {}, ...command }: GetSpec): Command {
  return {
    ...command,
    options: { ...options, ...(fields && fieldOptions(fields.summary !== undefined)) },
    async run(ctx) {
      const fetch = load(ctx);
      const mask = fields && chosenFields(ctx, fields.summary);
      const data = await readOne(ctx, (key) => fetch(key, mask));
      if (report) await stopIfUnfinished(ctx, report(ctx), data);
      await emit(ctx, data);
    },
  };
}
