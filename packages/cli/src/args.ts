import { parseArgs } from "node:util";
import type { Command, Option } from "./commands.js";
import { CliError, EXIT, EXIT_HELP } from "./errors.js";

export const globalOptions: Record<string, Option> = {
  help: { type: "boolean", short: "h", help: "Show help" },
  version: { type: "boolean", help: "Show the version" },
  json: { type: "boolean", help: "Print JSON (the default when piped)" },
  format: { type: "string", help: "Output format", choices: ["json", "table", "csv"] },
  out: { type: "string", help: "Write the result to a file" },
};

/** The words of the command line that are not options or their values, as far as that can be told without knowing the command. */
export function leadingWords(argv: string[], table: Command[]): string[] {
  const options = Object.assign({}, ...table.map((command) => command.options), globalOptions);
  const { positionals } = parseArgs({ args: argv, options, strict: false, allowPositionals: true });
  return positionals;
}

/** parseArgs reads `--lng -73.98` as two options, so a negative number is joined to its option first. */
function joinNegativeNumbers(argv: string[], options: Record<string, Option>): string[] {
  const joined: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const takesValue = argv[i].startsWith("--") && options[argv[i].slice(2)]?.type === "string";
    if (takesValue && /^-\.?\d/.test(argv[i + 1] ?? "")) joined.push(`${argv[i]}=${argv[++i]}`);
    else joined.push(argv[i]);
  }
  return joined;
}

export function parseCommand(command: Command | undefined, argv: string[]) {
  const options = { ...command?.options, ...globalOptions };
  const name = command?.path.join(" ");
  const hint = `Run "localfalcon ${name ? `${name} ` : ""}--help" for its options.`;
  const fail = (message: string): never => {
    throw new CliError(`${message}\n${hint}`, EXIT.usage);
  };

  let parsed;
  try {
    parsed = parseArgs({ args: joinNegativeNumbers(argv, options), options, strict: true, allowPositionals: true });
  } catch (error) {
    // Node adds advice about `--` after the first sentence, which does not help here.
    return fail((error as Error).message.split(". ")[0].replace(/\.?$/, "."));
  }
  const opts = parsed.values as Record<string, string | boolean | undefined>;
  const args = parsed.positionals.slice(command?.path.length ?? 0);
  if (opts.help || opts.version) return { args, opts };

  for (const [key, option] of Object.entries(options)) {
    if (opts[key] === undefined) {
      if (option.required) fail(`--${key} is required.`);
      if (option.default !== undefined) opts[key] = option.default;
    } else if (option.choices && !option.choices.includes(String(opts[key]))) {
      fail(`--${key} must be one of: ${option.choices.join(", ")}.`);
    }
  }
  if (opts.json && opts.format && opts.format !== "json") fail(`--json cannot be combined with --format ${opts.format}.`);
  // The argument is not repeated: it can be an API key given to the wrong command or option.
  if (args.length && command && !command.args) fail(`"${name}" takes no arguments.`);
  return { args, opts };
}

function columns(entries: [string, string][]): string {
  const width = Math.max(...entries.map(([left]) => left.length));
  return entries.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`).join("\n");
}

function optionLines(options: Record<string, Option>): string {
  return columns(
    Object.entries(options).map(([key, option]) => {
      const notes = [
        option.choices?.join(", "),
        option.default !== undefined && `default ${option.default}`,
      ].filter(Boolean);
      const help = [option.help, option.required && "(required)", notes.length && `(${notes.join("; ")})`];
      return [`${option.short ? `-${option.short}, ` : ""}--${key}${option.type === "string" ? " <value>" : ""}`, help.filter(Boolean).join(" ")];
    }),
  );
}

/** Help for one command, for a group of commands, or with an empty path for all of them. */
export function helpText(path: string[], table: Command[]): string {
  const command = table.find((c) => c.path.join(" ") === path.join(" "));
  const sections: string[] = [];

  if (command) {
    const usage = ["localfalcon", ...command.path, command.args, "[options]"].filter(Boolean).join(" ");
    sections.push(`Usage: ${usage}`, command.summary);
    if (command.note) sections.push(command.note);
    if (command.credits) sections.push(`Uses credits: ${command.credits}`);
    if (Object.keys(command.options).length) sections.push(`Options:\n${optionLines(command.options)}`);
  } else {
    const listed = table.filter((c) => path.every((word, i) => c.path[i] === word));
    sections.push(`Usage: ${["localfalcon", ...path, "<command>", "[options]"].join(" ")}`);
    for (const menu of new Set(listed.map((c) => c.menu))) {
      const entries = listed.filter((c) => c.menu === menu).map((c): [string, string] => [c.path.join(" "), c.summary]);
      sections.push(`${menu}:\n${columns(entries)}`);
    }
  }

  sections.push(`Global options:\n${optionLines(globalOptions)}`);
  sections.push(`Exit codes:\n${columns(Object.entries(EXIT_HELP))}`);
  if (command) sections.push(`Examples:\n${command.examples.map((example) => `  ${example}`).join("\n")}`);
  else if (table.length) {
    sections.push(
      "Without a terminal nothing is asked. What uses credits needs --max-credits <n>, and a change to a Business Profile needs --yes.\n" +
        "Results are then JSON.",
      'Run "localfalcon <command> --help" for one command.',
    );
  }
  return `${sections.join("\n\n")}\n`;
}
