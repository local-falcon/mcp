import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { commands, run, type Command } from "./commands.js";
import { CliError } from "./errors.js";
import { emit, guardOutput } from "./output.js";
import { fixtureCommands, testIo } from "./testIo.js";

async function call(argv: string[], table = fixtureCommands()) {
  const { io, written } = testIo();
  const code = await run(argv, io, table);
  return { code, ...written };
}

describe("run", () => {
  test("--help lists every command on stdout", async () => {
    const r = await call(["--help"]);
    expect(r.code).toBe(0);
    for (const name of ["account", "scan run", "scan list"]) expect(r.stdout).toContain(name);
    expect(r.stderr).toBe("");
  });

  test("no command prints the same help", async () => {
    expect(await call([])).toEqual(await call(["--help"]));
  });

  test("help and version work with the shipped table", async () => {
    const help = testIo();
    expect(await run(["--help"], help.io)).toBe(0);
    expect(help.written.stdout).toContain("Usage: localfalcon");
    const version = testIo();
    expect(await run(["--version"], version.io)).toBe(0);
    expect(version.written.stdout).toBe(`${pkg.version}\n`);
  });

  test("-h and help do the same as --help, for everything, a group and a command", async () => {
    for (const path of [[], ["scan"], ["scan", "run"]]) {
      const expected = await call([...path, "--help"]);
      expect(expected.code).toBe(0);
      expect(await call([...path, "-h"])).toEqual(expected);
      expect(await call(["help", ...path])).toEqual(expected);
    }
    expect(await call(["help", "help"])).toEqual(await call(["--help"]));
    expect(await call(["help", "help", "scan"])).toEqual(await call(["scan", "--help"]));
    expect((await call(["--help"])).stdout).toContain("-h, --help");
    expect(await call(["help", "scna"])).toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining('Did you mean "scan"?') });
  });

  test("command help has an example and says it uses credits", async () => {
    const r = await call(["scan", "run", "--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("localfalcon scan run PLACE --keyword pizza");
    expect(r.stdout).toContain("Uses credits");
  });

  test("group help lists only that group", async () => {
    const r = await call(["scan", "--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("scan list");
    expect(r.stdout).not.toContain("Show the account");
  });

  test("a group without a command is bad usage", async () => {
    const r = await call(["scan"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("scan run");
  });

  test.each([
    [["scna"], 'Did you mean "scan"?'],
    [["scan", "rnu"], 'Did you mean "scan run"?'],
    [["acount", "--help"], 'Did you mean "account"?'],
  ])("%p suggests the closest command", async (argv, hint) => {
    const r = await call(argv);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(hint);
    expect(r.stdout).toBe("");
  });

  test("an unknown command with nothing close gets no suggestion", async () => {
    const r = await call(["zzzzzz"]);
    expect(r.code).toBe(2);
    expect(r.stderr).not.toContain("Did you mean");
  });

  // An API key can be typed where a command belongs.
  test.each([
    [["scan", "abcdefghijkl"], '"scan" has no such command'],
    [["abcdefghijkl"], "Unknown command."],
    [["abcdefghijkl", "scan"], "Unknown command."],
    [["zzzzzz", "abcdefghijkl"], "Unknown command."],
    [["acount", "abcdefghijkl"], 'Did you mean "account"?'],
  ])("%p does not repeat a word that matches no command", async (argv, message) => {
    const r = await call(argv);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(message);
    expect(r.stderr).not.toContain("abcdefghijkl");
  });

  test.each([
    [["account", "--nope"]],
    [["account", "extra"]],
    [["scan", "run", "PLACE"]],
    [["scan", "run", "PLACE", "--keyword", "pizza", "--grid", "4"]],
  ])("%p is bad usage and runs nothing", async (argv) => {
    const seen: unknown[] = [];
    const r = await call(argv, fixtureCommands(seen));
    expect(r.code).toBe(2);
    expect(r.stderr).not.toBe("");
    expect(seen).toEqual([]);
  });

  test("passes arguments, options and defaults to the command", async () => {
    const seen: any[] = [];
    const r = await call(["--json", "scan", "run", "PLACE", "--keyword", "pizza", "--lng", "-73.98"], fixtureCommands(seen));
    expect(r.code).toBe(0);
    expect(seen[0].args).toEqual(["PLACE"]);
    expect({ ...seen[0].opts }).toEqual({ json: true, keyword: "pizza", lng: "-73.98", grid: "3" });
  });

  test("a CliError sets the exit code and writes safe text to stderr", async () => {
    const table = fixtureCommands();
    table[0].run = async () => { throw new CliError("Refused\u001b[2J", 4, { reason: "a\u202eb" }); };
    const r = await call(["account"], table);
    expect(r.code).toBe(4);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe('Refused[2J\n{"reason":"a\\u202eb"}\n');
  });

  test("any other error exits 1 without a stack trace", async () => {
    const table = fixtureCommands();
    table[0].run = async () => { throw new Error("socket hang up"); };
    const r = await call(["account"], table);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe("socket hang up\n");
  });
});

describe("output options", () => {
  /** A command that counts its calls, as one that spends credits would be counted. */
  function counting(list: boolean, during: () => void = () => {}) {
    const calls = { count: 0 };
    const command: Command = {
      path: ["buy"],
      summary: "Spend something",
      list,
      options: {},
      examples: ["localfalcon buy"],
      menu: "Test",
      run: async (ctx) => {
        calls.count++;
        during();
        const rows = [{ id: "r1" }];
        await emit(ctx, rows, list ? { rows, columns: ["id"] } : undefined);
      },
    };
    return { calls, table: [command] };
  }

  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "localfalcon-"));
    writeFileSync(join(dir, "file"), "");
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  test.each([
    ["CSV of a command that does not list", ["--format", "csv"]],
    ["an unknown format", ["--format", "xml"]],
    ["--json with another format", ["--json", "--format", "table"]],
    ["an empty --out", ["--out="]],
    ["--out in a folder that does not exist", ["--out", "DIR/missing/x.json"]],
    ["--out under a file", ["--out", "DIR/file/x.json"]],
    ["--out naming a folder", ["--out", "DIR"]],
    ["--out ending in /", ["--out", "DIR/nope/"]],
    ["--out ending in \\", ["--out", "DIR/nope\\"]],
    ["a bare folder name ending in /", ["--out", "nope-dir/"]],
  ])("%s is refused before the command runs", async (_name, options) => {
    const { calls, table } = counting(false);
    const r = await call(["buy", ...options.map((o) => o.replace("DIR", dir))], table);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).not.toBe("");
    expect(calls.count).toBe(0);
  });

  test("CSV is allowed for a command that lists", async () => {
    const { calls, table } = counting(true);
    const r = await call(["buy", "--format", "csv"], table);
    expect(r).toEqual({ code: 0, stdout: "id\r\nr1\r\n", stderr: "" });
    expect(calls.count).toBe(1);
  });

  test.each([["json"], ["csv"]])("a %s result that cannot be written to --out is printed instead", async (format) => {
    // The target passes the check, then turns into a folder while the command runs.
    const { calls, table } = counting(true, () => mkdirSync(join(dir, "out", "child"), { recursive: true }));
    const r = await call(["buy", "--format", format, "--out", join(dir, "out")], table);
    expect(r.code).toBe(1);
    expect(calls.count).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual([{ id: "r1" }]);
    expect(r.stderr).toContain("Could not write");
    expect(r.stderr).not.toMatch(/again|retry|re-?run/i);
    expect(readdirSync(dir).sort()).toEqual(["file", "out"]);
  });
});

describe("a closed pipe", () => {
  test.each([[0], [5]])("lets the command finish with exit %i", async (exit) => {
    const stream = new EventEmitter() as EventEmitter & { write(text: string): void };
    const written: string[] = [];
    stream.write = (text) => {
      written.push(text);
      stream.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    };
    const messages: string[] = [];
    const { io, written: rest } = testIo({ out: guardOutput(stream, (m) => messages.push(m)) });
    let finished = false;
    const table = fixtureCommands();
    table[0].run = async (ctx) => {
      ctx.io.out("first\n");
      await new Promise((resolve) => setImmediate(resolve));
      ctx.io.out("second\n");
      finished = true;
      if (exit) throw new CliError("Outcome unknown.", exit);
    };
    expect(await run(["account"], io, table)).toBe(exit);
    expect(finished).toBe(true);
    expect(written).toEqual(["first\n"]);
    expect(messages).toEqual([]);
    expect(rest.stderr).toBe(exit ? "Outcome unknown.\n" : "");
  });
});

test("every shipped command has a summary and an example", () => {
  for (const command of commands) {
    expect(command.summary).not.toBe("");
    expect(command.examples.length).toBeGreaterThan(0);
  }
});
