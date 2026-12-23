import { statSync } from "node:fs";
import { dirname } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { helpText as renderHelp, leadingWords, parseCommand } from "./args.js";
import { accountCommand } from "./cmd/account.js";
import { articleCommands } from "./cmd/articles.js";
import { authCommands } from "./cmd/auth.js";
import { campaignCommands } from "./cmd/campaigns.js";
import { gbpCommands } from "./cmd/gbp.js";
import { gbpEditCommands } from "./cmd/gbpEdit.js";
import { guardCommands } from "./cmd/guard.js";
import { locationCommands } from "./cmd/locations.js";
import { reportCommands } from "./cmd/reports.js";
import { scanCommands } from "./cmd/scan.js";
import { CliError, EXIT } from "./errors.js";
import { guided } from "./guided.js";
import type { Keys } from "./keys.js";
import { safeText, toJson } from "./output.js";
import { isInteractive } from "./screen.js";

export type Option = { type: "string" | "boolean"; short?: string; help: string; choices?: string[]; required?: boolean; default?: string };

export type Command = {
  path: string[];
  summary: string;
  args?: string;
  /** More about it, for its own help. */
  note?: string;
  options: Record<string, Option>;
  examples: string[];
  credits?: string;
  list?: boolean; // the result is a list, so it can be written as CSV
  menu: string; // its heading in help and in the guided screen
  run(ctx: Ctx): Promise<void>;
};

export type Ctx = {
  args: string[];
  opts: Record<string, string | boolean | undefined>;
  io: Io;
  /** A picture of the result that takes the place of its table, or nothing to print the result itself. */
  draw?(): string | undefined;
};

export type Io = {
  out(s: string): void;
  err(s: string): void;
  /** Asks a question. With `fresh`, what was typed before it is shown is dropped and cannot answer it. */
  ask(q: string, hidden?: boolean, fresh?: boolean): Promise<string>;
  readStdin(): Promise<string>;
  stdinTty: boolean;
  stdoutTty: boolean;
  stderrTty: boolean;
  color: boolean;
  /** The width of the terminal, when stdout is one. */
  columns?: number;
  /** Its height. */
  rows?: number;
  /** Single key presses, which only a terminal has. */
  keys?: Keys;
  env: Record<string, string | undefined>;
  home: string;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Calls `fn` once the time has passed, unless the function it returns is called first. */
  after(ms: number, fn: () => void): () => void;
  /** Records that something paid for has been sent, so that losing the output later is not reported as a plain failure. */
  wentThrough(what: string): void;
};

// The order here is the order of the headings in help, and of the commands under each: the most used comes first.
export const commands: Command[] = [
  ...scanCommands,
  ...campaignCommands,
  ...reportCommands,
  ...gbpCommands,
  ...gbpEditCommands,
  ...locationCommands,
  ...guardCommands,
  ...articleCommands,
  accountCommand,
  ...authCommands,
];

export function helpText(path: string[], table: Command[] = commands): string {
  return renderHelp(path, table);
}

/** Edits between two words, counting two swapped letters as one. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

function unknownCommand(words: string[], table: Command[]): CliError {
  // Compare as many words as were typed with each command and group of that length or shorter.
  const names = new Set(table.flatMap((c) => c.path.map((_, i) => c.path.slice(0, i + 1).join(" "))));
  let best: { name: string; typed: string; score: number } | undefined;
  for (const name of names) {
    const typed = words.slice(0, name.split(" ").length).join(" ");
    const score = distance(typed, name);
    if (score > 0 && score <= 2 && score < name.length / 2 + 0.5 && (!best || score < best.score)) {
      best = { name, typed, score };
    }
  }
  if (best) return new CliError(`Unknown command "${best.typed}". Did you mean "${best.name}"?`, EXIT.usage);
  // An API key can be typed where a command belongs, so only words that match a command are repeated.
  let known = 0;
  while (known < words.length && table.some((c) => words.slice(0, known + 1).every((word, i) => c.path[i] === word))) known++;
  const group = words.slice(0, known).join(" ");
  const problem = group ? `"${group}" has no such command.` : "Unknown command.";
  return new CliError(`${problem} Run "localfalcon ${group ? `${group} ` : ""}--help" to see the commands.`, EXIT.usage);
}

/**
 * Refuses output options that cannot work. This happens before the command runs, because
 * a command may spend credits and its result must not then be lost or refused.
 */
function checkOutput(command: Command, opts: Ctx["opts"]): void {
  if (opts.format === "csv" && !command.list) {
    throw new CliError(`"${command.path.join(" ")}" does not return a list, so it cannot be written as CSV. Use --json.`, EXIT.usage);
  }
  const out = opts.out as string | undefined;
  if (out === undefined) return;
  const isDirectory = (path: string) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  // dirname drops a trailing separator, so "no-such-folder/" would otherwise pass.
  if (!out || /[\\/]$/.test(out) || !isDirectory(dirname(out)) || isDirectory(out)) {
    throw new CliError(`--out must name a file in a folder that exists: ${out}`, EXIT.usage);
  }
}

async function dispatch(argv: string[], io: Io, table: Command[]): Promise<void> {
  if (argv[0] === "help") return dispatch(argv[1] === "help" ? argv.slice(1) : ["--help", ...argv.slice(1)], io, table);
  const words = leadingWords(argv, table);
  const command = table
    .filter((c) => c.path.every((word, i) => words[i] === word))
    .sort((a, b) => b.path.length - a.path.length)[0];
  const isGroup = !command && table.some((c) => words.every((word, i) => c.path[i] === word));
  if (!command && !isGroup && words.length) throw unknownCommand(words, table);

  const { args, opts } = parseCommand(command, argv);
  if (opts.version) return io.out(`${pkg.version}\n`);
  const path = command?.path ?? words;
  if (opts.help || !path.length) return io.out(renderHelp(path, table));
  if (!command) throw new CliError(`"${path.join(" ")}" needs a command.\n\n${renderHelp(path, table)}`, EXIT.usage);

  checkOutput(command, opts);
  await command.run({ args, opts, io });
}

/** Runs one command line and returns the exit code. An empty one at a terminal opens the guided screen. */
export async function run(argv: string[], io: Io, table: Command[] = commands): Promise<number> {
  try {
    if (!argv.length && isInteractive(io)) return await guided(io, table, (own, ownIo) => run(own, ownIo, table));
    await dispatch(argv, io, table);
    return EXIT.ok;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.err(`${safeText(message).trimEnd()}\n`);
    if (!(error instanceof CliError)) return EXIT.apiFailure;
    if (error.detail) io.err(`${toJson(error.detail)}\n`);
    return error.exit;
  }
}
