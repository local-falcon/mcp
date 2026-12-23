import { randomUUID } from "node:crypto";
import { chmod, lstat, realpath, rm, stat, writeFile } from "node:fs/promises";
import type { Ctx } from "./commands.js";
import { CliError, EXIT } from "./errors.js";
import { renameFile } from "./files.js";
import { cells, cut } from "./width.js";

// C0 controls other than tab and newline, DEL, C1 controls, and the marks that reorder text.
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Text that cannot move the cursor, restyle the terminal or reorder what is shown. */
export function safeText(s: string): string {
  return s.replace(UNSAFE, "");
}

/** JSON with what safeText drops, and the tag characters that nothing shows, written as escapes, so that no data is lost or hidden. */
export function toJson(data: unknown, indent?: number): string {
  // JSON.stringify already escapes the C0 controls, and the newlines left are its own indentation.
  return (JSON.stringify(data, null, indent) ?? "null").replace(
    /[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|\udb40[\udc00-\udc7f]/g,
    (found) => found.split("").map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""),
  );
}

/** Drops the `_mcp_` fields that the shared client adds as notes for AI tools. */
function withoutMcpFields<T>(data: T): T {
  if (Array.isArray(data)) return data.map(withoutMcpFields) as T;
  if (data === null || typeof data !== "object") return data;
  const kept = Object.entries(data).filter(([key]) => !key.startsWith("_mcp_"));
  return Object.fromEntries(kept.map(([key, value]) => [key, withoutMcpFields(value)])) as T;
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? toJson(value) : String(value);
}

function csvCell(value: unknown): string {
  let text = safeText(cellText(value));
  // A spreadsheet would run a string that starts like a formula. Numbers are left alone.
  if (typeof value === "string" && /^[=+\-@\t]/.test(text)) text = `'${text}`;
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function toCsv(rows: object[], columns: string[]): string {
  const lines = [columns, ...rows.map((row) => columns.map((column) => (row as Record<string, unknown>)[column]))];
  return lines.map((line) => `${line.map(csvCell).join(",")}\r\n`).join("");
}

const WIDEST_CELL = 60;
const NARROWEST_CELL = 30;

/** The list form of a result. `text` names the columns of free text, which a table on a terminal may cut. An ID, a key or a link is never one: people copy those. */
export type ListView = { rows: object[]; columns: string[]; text?: string[] };

/** With the width of a window, long free text is cut to about half of it. */
function toTable({ rows, columns, text = [] }: ListView, window?: number): string {
  const most = window === undefined ? Infinity : Math.max(NARROWEST_CELL, Math.min(WIDEST_CELL, Math.floor(window / 2)));
  const oneLine = (value: unknown, column?: string) => cut(safeText(cellText(value)).replace(/[\t\n]+/g, " "), column !== undefined && text.includes(column) ? most : Infinity);
  const lines = [
    columns.map((column) => oneLine(column)),
    ...rows.map((row) => columns.map((column) => oneLine((row as Record<string, unknown>)[column], column))),
  ];
  const widths = columns.map((_, i) => Math.max(...lines.map((line) => cells(line[i]))));
  return lines.map((line) => `${line.map((text, i) => text + " ".repeat(widths[i] - cells(text))).join("  ").trimEnd()}\n`).join("");
}

function ifMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
}

/**
 * Replaces a regular file only once all of it has been written, keeping its permissions.
 * Anything else, such as a device or a named pipe, is written into. Links are followed.
 */
async function writeOut(path: string, text: string): Promise<void> {
  const found = await stat(path).catch(ifMissing);
  if (found && !found.isFile()) return writeFile(path, text);
  // A link to a file that is not there yet: writing through it creates that file.
  if (!found && (await lstat(path).catch(ifMissing))?.isSymbolicLink()) return writeFile(path, text);

  const target = found ? await realpath(path) : path;
  const mode = found && found.mode & 0o7777;
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { flag: "wx", mode });
    // The mode given at creation is narrowed by the umask.
    if (mode !== undefined) await chmod(temporary, mode);
    renameFile(temporary, target);
  } catch (error) {
    // A failure to clean up must not replace the reason the write failed.
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Writes a command's result: a table for someone reading a terminal, JSON otherwise,
 * or what --json, --format and --out ask for. `view` is the list form of the data.
 */
export async function emit(ctx: Ctx, result: unknown, list?: ListView): Promise<void> {
  const { io, opts } = ctx;
  // Everything a command prints passes through here.
  const data = withoutMcpFields(result);
  const view = list && { ...list, rows: withoutMcpFields(list.rows) };
  const out = opts.out as string | undefined;
  const format = opts.json ? "json" : (opts.format ?? (io.stdoutTty && !out ? "table" : "json"));

  // The command has already run, so a result that cannot be written as asked is printed, not lost.
  const printInstead = (problem: string): never => {
    io.out(`${toJson(data, 2)}\n`);
    throw new CliError(`${problem}\nThe result was printed to stdout as JSON instead.`, EXIT.apiFailure);
  };

  let text: string;
  if (format === "csv") {
    if (!view) return printInstead("This result is not a list, so it cannot be written as CSV.");
    text = toCsv(view.rows, view.columns);
  } else if (format === "table" && view) {
    // Only someone looking at it in a window has no use for a very long text.
    text = toTable(view, io.stdoutTty && !out ? io.columns || 2 * WIDEST_CELL : undefined);
  } else {
    text = (format === "table" ? ctx.draw?.() : undefined) ?? `${toJson(data, 2)}\n`;
  }

  if (!out) return io.out(text);
  try {
    await writeOut(out, text);
  } catch (error) {
    printInstead(`Could not write ${out}: ${(error as Error).message}`);
  }
  io.err(`Wrote ${safeText(out)}\n`);
}

/** Colour only for a terminal that has not asked to do without it. */
export function colorFor(env: Record<string, string | undefined>, tty: boolean): boolean {
  return tty && !env.NO_COLOR && env.TERM !== "dumb";
}

/**
 * Writes to a stream until it fails. A reader such as `head` may close the pipe early,
 * which is not a failure: the rest is dropped and the command carries on to its own exit code.
 */
export function guardOutput(
  stream: { write(text: string): unknown; on(event: "error", listener: (error: NodeJS.ErrnoException) => void): unknown },
  failed: (message: string) => void,
): (text: string) => void {
  let stopped = false;
  stream.on("error", (error) => {
    if (!stopped && error.code !== "EPIPE") failed(`Could not write the output: ${safeText(error.message)}\n`);
    stopped = true;
  });
  return (text) => {
    if (!stopped) stream.write(text);
  };
}
