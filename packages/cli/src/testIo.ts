import type { Command, Io } from "./commands.js";

/** An Io that keeps what was written, for tests. Its clock moves only when something sleeps, and nothing set with `after` comes due. */
export function testIo(over: Partial<Io> = {}) {
  const written = { stdout: "", stderr: "" };
  let clock = 0;
  const io: Io = {
    out: (s) => { written.stdout += s; },
    err: (s) => { written.stderr += s; },
    ask: async () => { throw new Error("no prompt expected"); },
    readStdin: async () => "",
    stdinTty: false,
    stdoutTty: false,
    stderrTty: false,
    color: false,
    env: {},
    home: "",
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    after: () => () => {},
    wentThrough: () => {},
    ...over,
  };
  return { io, written };
}

/** A command table standing in for the shipped one. */
export function fixtureCommands(seen: unknown[] = []): Command[] {
  const record: Command["run"] = async (ctx) => { seen.push({ args: ctx.args, opts: ctx.opts }); };
  return [
    {
      path: ["account"],
      summary: "Show the account",
      options: {},
      examples: ["localfalcon account"],
      menu: "Account",
      run: record,
    },
    {
      path: ["scan", "run"],
      summary: "Run a scan",
      args: "<place-id>",
      options: {
        keyword: { type: "string", help: "Search term", required: true },
        lng: { type: "string", help: "Longitude" },
        grid: { type: "string", help: "Grid size", choices: ["3", "5"], default: "3" },
      },
      examples: ["localfalcon scan run PLACE --keyword pizza"],
      credits: "one per grid point",
      menu: "Scans",
      run: record,
    },
    {
      path: ["scan", "list"],
      summary: "List scans",
      list: true,
      options: {},
      examples: ["localfalcon scan list"],
      menu: "Scans",
      run: record,
    },
  ];
}
