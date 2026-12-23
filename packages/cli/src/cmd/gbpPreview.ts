import type { Io } from "../commands.js";
import { safeText } from "../output.js";
import { cells, graphemes } from "../width.js";
import type { Edit } from "./gbpState.js";

const MARK = "  | ";

/** Cuts a line where the terminal would, so that no part of it starts a row without its mark. */
function wrap(line: string, width: number): string[] {
  const rows = [""];
  for (const mark of graphemes(line.replaceAll("\t", "    "))) {
    if (rows.at(-1) && cells(rows.at(-1)! + mark) > width) rows.push("");
    rows[rows.length - 1] += mark;
  }
  return rows;
}

/** A value after its label, or below it with each row marked: other people wrote some of these texts, and must not pass for the preview. */
function lines(io: Io, label: string, value: string): string[] {
  const text = safeText(value);
  const width = io.columns || Infinity;
  const line = `${label}: ${text}`;
  if (!text.includes("\n") && cells(line) < width) return [line];
  return [`${label}:`, ...text.split("\n").flatMap((row) => wrap(row, Math.max(1, width - MARK.length - 1))).map((row) => MARK + row)];
}

/** Shows all of what an edit will do, on stderr. `removed` is what sending it would take away. */
export function showEdit(io: Io, edit: Edit, notes: string[], removed: string[]): void {
  const { business, about, changes } = edit;
  const shown = [
    edit.action,
    ...lines(io, "Business", business.name),
    ...lines(io, "Address", business.address ?? "(no public address)"),
    "",
    ...(about.length ? [...about.flatMap(([label, value]) => lines(io, label, value)), ""] : []),
    ...changes.flatMap(({ field, now, next }) => [safeText(field), ...lines(io, "  now", now ?? "(none)"), ...lines(io, "  will be", next), ""]),
    ...(removed.length ? ["Would be removed:", ...removed.map((entry) => `  ${safeText(entry)}`), ""] : []),
    ...(notes.length ? [...notes, ""] : []),
  ];
  io.err(`${shown.join("\n")}\n`);
}
