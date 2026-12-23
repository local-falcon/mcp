import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import type { Command } from "./commands.js";
import { noWaiting } from "./testClock.js";

// External I/O is replaced at the HTTP boundary: no test can reach the live API.
type Request = { path: string; fields: Record<string, string> };
type Reply = { status?: number; body?: unknown };
const requests: Request[] = [];
let answers: Record<string, (request: Request, index: number) => Reply | Promise<Reply>>;
mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { body?: unknown }) => {
    const { hostname, pathname: path } = new URL(String(url));
    expect(hostname).toBe("api.localfalcon.com");
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) for (const [key, value] of init.body.entries()) fields[key] = String(value);
    const request = { path, fields };
    const index = sent(path).length;
    requests.push(request);
    const name = Object.keys(answers).find((prefix) => path.startsWith(prefix));
    if (!name) throw new Error(`unexpected request to ${path}`);
    const { status = 200, body } = await answers[name](request, index);
    return { ok: status < 300, status, text: async () => JSON.stringify(body) };
  },
}));
const { commands, run } = await import("./commands.js");
const { menuOrder, topMenu } = await import("./guided.js");
const { argvFor, fieldsOf } = await import("./inputs.js");
const { testIo } = await import("./testIo.js");
const { testTerminal } = await import("./testTerminal.js");

const RUN = "/v2/run-scan/";
const LOCATIONS = "/v1/locations/";
const ACCOUNT = "/v2/account";
const REPORTS = "/v1/reports/";
const CAMPAIGNS = "/v1/campaigns/";
const KEY = "1a2b3c4d5e6f7a8";
const SAME = "Same thing as a command";
const PLACE = "ChIJexample123abc456";

const sent = (path: string) => requests.filter((r) => r.path.startsWith(path));
const ok = (data: unknown): Reply => ({ body: { code: 200, success: true, message: false, data } });
const saved = (n: number, more: object = {}) => ({
  place_id: n ? `${PLACE}${n}` : PLACE, platform: "google", name: n ? `Shop ${n}` : "Example Cafe", address: `${n} Main St`, lat: "40.71", lng: "-74.00", ...more,
});
const points = Array.from({ length: 81 }, (_, i) => ({ lat: 41 - Math.floor(i / 9) * 0.01, lng: -74 + (i % 9) * 0.01, rank: (i % 9) + 1 }));
const report = {
  report_key: KEY, keyword: "pizza", platform: "google", date: "2026-01-31", grid_size: "9", radius: "2", measurement: "mi",
  location: { name: "Example Cafe" }, arp: "3.10", solv: "41.00", data_points: points,
};

beforeAll(noWaiting.begin);
afterAll(noWaiting.end);

let home: string;
let t: ReturnType<typeof testTerminal>;
let listeners: number;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "localfalcon-guided-"));
  listeners = process.listenerCount("SIGINT");
  requests.length = 0;
  answers = {
    [ACCOUNT]: () => ok({ email: "you@example.com", credits: { total_usable_credits: 12450 } }),
    [LOCATIONS]: () => ok({ locations: [saved(0), saved(1)], next_token: false }),
    [RUN]: () => ({ status: 202, body: { code: 202, success: true, data: { report_key: KEY, status: "pending" } } }),
    [`${REPORTS}${KEY}`]: () => ok(report),
    [REPORTS]: () => ok({ reports: [report], next_token: false }),
    [CAMPAIGNS]: () => ok({ reports: [{ report_key: KEY, name: "Weekly", status: "scheduled", next_run_date: "2026-03-01" }], next_token: false }),
  };
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  expect(process.listenerCount("SIGINT")).toBe(listeners);
});

const TOP = "What would you like to do?";
/** Opens the screen as `localfalcon` alone does. */
function open(over: Parameters<typeof testTerminal>[0] = {}, table = commands) {
  t = testTerminal({ home, ...over, env: { LOCAL_FALCON_API_KEY: "test-only-key", ...over.env } });
  return run([], t.io, table);
}
/** Moves to an item in the list on the screen, and picks it. */
async function pick(label: string) {
  const name = label.replace(/[()?.]/g, "\\$&");
  await t.until(new RegExp(`^ {3}[ ❯] ${name}`, "m"));
  for (let i = 0; i < 40; i++) {
    if (new RegExp(`❯ ${name}`).test(t.shown())) return t.press("enter");
    await t.press("down");
  }
  throw new Error(`Could not pick ${label}:\n${t.shown()}`);
}
async function quit(done: Promise<number>) {
  await t.until("press enter to go on");
  await t.press("q");
  const code = await done;
  expect(t.restored()).toBe(true);
  return code;
}

describe("opening", () => {
  test("shows the header and the headings in order", async () => {
    const done = open();
    await t.until(TOP);
    expect(t.shown()).toBe(
      `
   LOCAL FALCON                             v${pkg.version}
   Signed in as you@example.com  ·  12,450 credits

   What would you like to do?
   ❯ Scans                    run one, or estimate the cost
     Campaigns                create, run, pause, resume
     Reports                  scans, trends, competitors, keywords
     Reviews and profile      read and change a Google Business Profile
     Locations                saved, search, add
     Falcon Guard             see alerts and changes
     Help articles            search how things work
     Account                  plan, credits, sign in or out

   ↑↓ move   enter select   esc back   q quit`.slice(1),
    );
    expect(t.written.stderr).toContain("\u001b[38;2;231;41;44m");
    expect(t.written.stdout).toBe("");
    await t.press("q");
    expect(await done).toBe(0);
    expect(t.restored()).toBe(true);
    expect(sent(ACCOUNT)).toHaveLength(1);
  });

  test.each([["esc", 0], ["ctrl-c", 130]])("%s at the top ends with %p", async (key, exit) => {
    const done = open();
    await t.until(TOP);
    await t.press(key);
    expect(await done).toBe(exit);
    expect(t.restored()).toBe(true);
  });

  test("the input ending quits", async () => {
    const done = open();
    await t.until(TOP);
    t.stdin.end();
    expect(await done).toBe(0);
    expect(t.restored()).toBe(true);
  });

  test.each([
    ["stdin", { stdinTty: false }],
    ["stdout", { stdoutTty: false }],
    ["stderr", { stderrTty: false }],
    ["CI", { env: { CI: "true" } }],
    ["a dumb terminal", { env: { TERM: "dumb" } }],
  ])("without %s it prints help and never reads a key", async (_name, over) => {
    const { io, written } = testIo({
      stdinTty: true, stdoutTty: true, stderrTty: true,
      keys: { listen: () => { throw new Error("no key expected"); }, release: async () => {} },
      readStdin: async () => { throw new Error("no input expected"); },
      ...over,
    });
    expect(await run([], io)).toBe(0);
    expect(written.stdout).toContain("Usage: localfalcon");
    expect(written.stderr).toBe("");
    expect(requests).toEqual([]);
  });

  test("any argument skips it", async () => {
    t = testTerminal({ home });
    expect(await run(["--help"], t.io)).toBe(0);
    expect(t.written.stdout).toContain("Usage: localfalcon");
  });

  test.each([
    ["slow", () => new Promise<Reply>(() => {})],
    ["failing", () => ({ status: 400, body: { code: 400, success: false, message: "No." } })],
  ])("a %s account reply does not hold up the menu", async (_name, answer) => {
    answers[ACCOUNT] = answer;
    const done = open();
    if (_name === "slow") {
      await t.until("Loading");
      while (!sent(ACCOUNT).length) await new Promise((resolve) => setImmediate(resolve));
      t.elapse(2999);
      expect(t.shown()).not.toContain(TOP);
      t.elapse(1);
    }
    await t.until(TOP);
    expect(t.shown()).not.toContain("igned in");
    expect(t.shown()).toContain("❯ Scans");
    await t.press("q");
    expect(await done).toBe(0);
  });

  test("a failure nobody expected restores the terminal and is reported", async () => {
    const done = open({}, [{ ...commands[0], get summary(): string { throw new Error("boom"); } } as Command]);
    await t.until(TOP);
    await t.press("enter");
    expect(await done).toBe(1);
    expect(t.shown()).toContain("boom");
    expect(t.restored()).toBe(true);
  });
});

describe("not signed in", () => {
  const none = { LOCAL_FALCON_API_KEY: undefined };

  test("the first choice is to sign in, and the menu follows", async () => {
    const table = commands.map((c) =>
      c.path.join(" ") !== "auth login" ? c : {
        ...c,
        run: async () => {
          mkdirSync(join(home, ".localfalcon"));
          writeFileSync(join(home, ".localfalcon", "config.json"), JSON.stringify({ apiKey: "test-only-key" }));
        },
      });
    const done = open({ env: none }, table);
    await t.until("❯ Sign in");
    expect(t.shown()).toContain("Not signed in");
    expect(t.shown()).not.toContain("Scans");
    expect(requests).toEqual([]);
    await t.press("enter");
    await t.until("localfalcon auth login");
    await t.press("enter");
    await t.until("❯ Scans");
    expect(t.shown()).toContain("Signed in as you@example.com");
    await t.press("q");
    expect(await done).toBe(0);
  });

  test("a refused key counts as not signed in, and says why", async () => {
    answers[ACCOUNT] = () => ({ status: 401, body: { code: 401, success: false, message: "The key is not valid." } });
    const done = open();
    await t.until("❯ Sign in");
    expect(t.shown()).toContain("LOCAL_FALCON_API_KEY");
    await pick("Quit");
    expect(await done).toBe(0);
  });
});

describe("the menu", () => {
  test("every heading has its place", () => {
    expect([...new Set(commands.map((c) => c.menu))].filter((menu) => !menuOrder.includes(menu))).toEqual([]);
  });

  test("the most used command of a heading comes first", () => {
    const first = Object.fromEntries(menuOrder.map((menu) => [menu, commands.find((c) => c.menu === menu)!.path.join(" ")]));
    expect(first).toEqual({
      Scans: "scan run", Campaigns: "campaigns list", Reports: "reports list", "Reviews and profile": "gbp profile", Locations: "locations list",
      "Falcon Guard": "guard list", "Help articles": "help-articles search", Account: "account",
    });
  });

  test("a heading without a place is added at the end", () => {
    const extra = { ...commands[0], path: ["new"], menu: "New things" };
    expect(topMenu([extra, ...commands]).at(-1)?.label).toBe("New things");
  });

  test("every command except signing in can be reached", async () => {
    const reached: string[] = [];
    const done = open();
    for (const menu of menuOrder) {
      await pick(menu);
      await t.until("esc back");
      for (const command of commands.filter((c) => c.menu === menu && c.path.join(" ") !== "auth login")) {
        expect(t.shown()).toContain(command.summary);
        reached.push(command.path.join(" "));
      }
      expect(t.shown()).not.toContain("Sign in with your browser");
      await t.press("esc");
      await t.until(TOP);
    }
    await t.press("q");
    await done;
    expect(reached.sort()).toEqual(commands.map((c) => c.path.join(" ")).filter((name) => name !== "auth login").sort());
  });

  test("no command is asked for what only scripts need, and what is required is always asked", () => {
    const never = ["yes", "json", "format", "fields", "full", "out", "max-credits", "timeout", "wait", "confirm"];
    for (const command of commands) {
      const { asked, more } = fieldsOf(command);
      const names = [...asked, ...more].map((f) => f.name);
      expect(names.filter((name) => never.includes(name))).toEqual([]);
      // A file is only asked for where there is no other way.
      expect(names.includes("file")).toBe(command.options.file?.required === true);
      const required = Object.entries(command.options).filter(([, o]) => o.required || o.help.includes("(required without --file)")).map(([name]) => name);
      expect(asked.map((f) => f.name)).toEqual(expect.arrayContaining(required));
      if (command.args) expect(asked.some((f) => !f.option)).toBe(true);
      // Nothing is left out by accident.
      expect(new Set(names).size).toBe(names.length);
    }
  });

  test("a new command is asked for by its own description", () => {
    const fresh: Command = {
      path: ["fresh", "thing"], summary: "Do it", menu: "Scans", examples: [], args: "<thing-id>",
      options: { shape: { type: "string", help: "The shape", required: true }, "extra-care": { type: "boolean", help: "Take care" } },
      run: async () => {},
    };
    const { asked, more } = fieldsOf(fresh);
    expect(asked.map((f) => f.label)).toEqual(["Thing ID", "Shape"]);
    expect(more.map((f) => f.label)).toEqual(["Extra care"]);
  });
});

/** Waits for the question about the cost, which is asked once the input has been quiet. */
async function question() {
  await t.until("If auto recharge is on in your account, it may add credits.");
  await t.quiet(50);
  await t.until("Continue? [y/N]");
}

describe("what is typed before the cost is shown", () => {
  const argv = ["scan", "run", "--place-id", PLACE, "--keyword", "pizza", "--grid", "9", "--radius", "2"];
  /** Runs a scan as far as reading the balance, which stays unanswered until `show`. */
  async function start() {
    const held = Promise.withResolvers<Reply>();
    answers[ACCOUNT] = () => held.promise;
    t = testTerminal({ home, env: { LOCAL_FALCON_API_KEY: "test-only-key" } });
    const done = run(argv, t.io);
    while (!sent(ACCOUNT).length) await new Promise((resolve) => setImmediate(resolve));
    return { done, show: () => held.resolve(ok({ credits: { total_usable_credits: 12450 } })) };
  }

  test.each([
    ["y and enter", () => t.press("y", "enter")],
    ["a pasted y with a line break", async () => t.send("y\r\n")],
    ["a marked paste", async () => t.send("\u001b[200~y\r\u001b[201~")],
    ["enter alone", () => t.press("enter")],
  ])("%s does not answer the question, and an answer after it does", async (_name, type) => {
    const { done, show } = await start();
    await type();
    show();
    await question();
    await t.quiet(1000);
    expect(t.shown()).toEndWith("Continue? [y/N]");
    expect(t.shown()).toContain("Your balance is 12,450 credits.");
    expect(sent(RUN)).toHaveLength(0);
    await t.press("y", "enter");
    expect(await done).toBe(0);
    expect(sent(RUN)).toHaveLength(1);
    expect(t.restored()).toBe(true);
  });

  test("the question waits for the input to stop", async () => {
    const { done, show } = await start();
    show();
    await t.until("it may add credits.");
    for (let i = 0; i < 4; i++) {
      await t.quiet(40);
      t.stdin.write("\r");
    }
    await t.quiet(40);
    expect(t.shown()).not.toContain("Continue?");
    await t.quiet(10);
    expect(t.shown()).toEndWith("Continue? [y/N]");
    await t.press("n", "enter");
    expect(await done).toBe(4);
    expect(sent(RUN)).toHaveLength(0);
  });

  test("Ctrl-C among it cancels", async () => {
    const { done, show } = await start();
    t.send("y\u0003\r");
    show();
    expect(await done).toBe(4);
    expect(t.shown()).toContain("Cancelled. Nothing was sent.");
    expect(t.shown()).not.toContain("Continue?");
    expect(sent(RUN)).toHaveLength(0);
    expect(t.restored()).toBe(true);
  });

  test("the input ending is a no", async () => {
    const { done, show } = await start();
    t.stdin.end();
    show();
    expect(await done).toBe(4);
    expect(sent(RUN)).toHaveLength(0);
    expect(t.restored()).toBe(true);
  });
});

describe("a scan", () => {
  /** Answers everything up to the question about the cost. */
  async function toCost(keyword = "pizza") {
    await pick("Scans");
    await pick("Run a scan of a business and keyword");
    await pick("Example Cafe");
    await t.until("Search term to check");
    await t.press(keyword, "enter");
    await pick("Google Maps");
    await t.until("❯ 9 x 9");
    await t.press("enter");
    await t.until("Miles from the center");
    await t.press("enter");
    await t.until("AI Analysis");
    await t.press("enter");
    await pick("Go ahead");
    await question();
    // The question is asked with the terminal as any command would find it.
    expect(t.proc.listenerCount("SIGTERM")).toBe(0);
    expect(t.screen.state.pasteMode).toBe(false);
    expect(t.shown()).toContain("This scan will use 81 credits.");
    expect(sent(RUN)).toHaveLength(0);
  }

  test("declining the cost sends nothing", async () => {
    const done = open();
    await toCost();
    await t.press("n", "enter");
    await t.until("Nothing was sent.");
    await t.until("press enter to go on");
    await t.press("enter");
    // The answers are kept, so that one of them can be changed.
    await t.until("❯ Go ahead");
    expect(t.shown().split(SAME)[1]).toMatch(/Keyword +pizza\n/);
    await t.press("enter");
    await t.until(/Continue[^]*may add credits/);
    await t.quiet(50);
    await t.press("y", "enter");
    await t.until(/Same thing[^]*Same thing/);
    expect(await quit(done)).toBe(0);
    expect(sent(RUN)).toHaveLength(1);
  });

  test("the command is printed whole in a narrow window", async () => {
    const done = open({ columns: 60 });
    await toCost("a rather long keyword for a pizza place");
    await t.press("n", "enter");
    await t.until("press enter to go on");
    expect(t.written.stderr).toContain(`\nlocalfalcon scan run --place-id ${PLACE} --keyword 'a rather long keyword for a pizza place' --grid 9 --radius 2 --wait\n`);
    await quit(done);
  });

  test("accepting it sends one scan, shows the map and gives the command", async () => {
    const done = open();
    await toCost('the "best" pizza');
    await t.press("y", "enter");
    await t.until("press enter to go on");
    expect(sent(RUN)).toHaveLength(1);
    expect(sent(RUN)[0].fields).toMatchObject({ place_id: PLACE, keyword: 'the "best" pizza', grid_size: "9", radius: "2", measurement: "mi", platform: "google" });
    expect(t.written.stdout).toContain("9x9 grid");
    expect(t.shown()).toContain("Rank  1   2   3");
    expect(t.shown()).toContain(`Continue? [y/N] y\n\nScan accepted. Report key: ${KEY}.\n\nExample Cafe · "pizza"`);
    // PowerShell cannot pass a double quote on.
    if (process.platform === "win32") {
      expect(t.shown()).toMatch(/command is not shown[^]*Its options: localfalcon scan run --help/);
      expect(t.shown()).not.toContain("--keyword");
    } else expect(t.written.stderr).toContain(`localfalcon scan run --place-id ${PLACE} --keyword 'the "best" pizza' --grid 9 --radius 2 --wait`);
    expect(t.shown()).not.toContain("--yes");
    await t.until("press enter to go on");
    await t.press("enter");
    await t.until("Run a scan of a business and keyword");
    // The balance shown before is out of date now.
    expect(t.shown().split("scan run")[1]).toContain("Signed in as you@example.com\n");
    await t.press("q");
    expect(await done).toBe(0);
    expect(sent(RUN)).toHaveLength(1);
  });

  test("Ctrl-C at the cost sends nothing and comes back", async () => {
    const done = open();
    await toCost();
    await t.press("ctrl-c");
    await t.until("Cancelled. Nothing was sent.");
    expect(await quit(done)).toBe(0);
    expect(sent(RUN)).toHaveLength(0);
  });

  test("Ctrl-C while it runs stops the wait and comes back, and nothing goes on checking", async () => {
    answers[`${REPORTS}${KEY}`] = () => {
      if (sent(`${REPORTS}${KEY}`).length === 2) setImmediate(() => process.emit("SIGINT"));
      return { status: 202, body: { code: 202, success: true, data: { report_key: KEY, status: "pending" } } };
    };
    const done = open();
    await toCost();
    await t.press("y", "enter");
    await t.until("The scan is still running. Do not run the scan again.");
    await t.until("press enter to go on");
    const checks = sent(REPORTS).length;
    for (let i = 0; i < 200; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(sent(REPORTS).length).toBeLessThanOrEqual(checks + 1);
    expect(await quit(done)).toBe(0);
    expect(sent(RUN)).toHaveLength(1);
  });

  test("esc goes back a question and keeps the answers", async () => {
    const done = open();
    await pick("Scans");
    await pick("Run a scan of a business and keyword");
    await pick("Shop 1");
    await t.until("Search term to check");
    await t.press("pizza", "enter");
    await t.until("Where to check");
    await t.press("esc");
    await t.until("❯ pizza");
    expect(t.shown()).toMatch(/Location +Shop 1/);
    await t.press("esc");
    await t.until("❯ Shop 1");
    await t.press("esc");
    await t.until("Show what a scan would cost");
    await t.press("ctrl-c");
    expect(await done).toBe(130);
  });

  test("an Apple location is scanned on Apple Maps unless changed", async () => {
    answers[LOCATIONS] = () => ok({ locations: [saved(0, { platform: "apple", place_id: "I12AB" })], next_token: false });
    const done = open();
    await pick("Scans");
    await pick("Run a scan of a business and keyword");
    await pick("Example Cafe");
    await t.until("Search term to check");
    await t.press("pizza", "enter");
    await t.until("❯ Apple Maps");
    await t.press("ctrl-c");
    await done;
  });

  test("an estimate asks only for what sets the cost", async () => {
    const done = open();
    await pick("Scans");
    await pick("Show what a scan would cost, without running it");
    await t.until("❯ 9 x 9");
    await t.press("enter");
    await t.until("AI Analysis");
    await t.press("y");
    await t.until(SAME);
    expect(t.shown()).toContain("localfalcon scan estimate --grid 9 --ai-analysis");
    expect(await quit(done)).toBe(0);
  });
});

describe("the pickers", () => {
  test("a location shows its platform after its address", async () => {
    answers[LOCATIONS] = () => ok({ locations: [saved(0, { platform: "apple" })], next_token: false });
    const done = open();
    await pick("Falcon Guard");
    await pick("Show a monitored location's changes and figures");
    await t.until("0 Main St · Apple Maps");
    await t.press("ctrl-c");
    await done;
  });

  test("a first page without anything to pick leads to the next ones", async () => {
    answers[LOCATIONS] = (r) =>
      r.fields.next_token
        ? ok({ locations: [saved(101, { name: "Far Cafe" })], next_token: false })
        : ok({ locations: Array.from({ length: 100 }, () => ({ name: "No ID" })), next_token: "2" });
    const done = open();
    await pick("Falcon Guard");
    await pick("Show a monitored location's changes and figures");
    await t.until("❯ Far Cafe");
    await t.press("ctrl-c");
    await done;
  });

  test("locations that cannot be picked are not called none", async () => {
    answers[LOCATIONS] = () => ok({ locations: [{ name: "No ID" }], next_token: false });
    const done = open();
    await pick("Falcon Guard");
    await pick("Show a monitored location's changes and figures");
    await t.until("Enter a place ID");
    expect(t.shown()).not.toContain("You have no saved locations.");
    await t.press("ctrl-c");
    await done;
  });

  test("names of locations cannot control the terminal", async () => {
    answers[LOCATIONS] = () => ok({ locations: [saved(0, { name: "Bad\u001b[2J\u202eName", address: "1\u009b2J St" })], next_token: false });
    const done = open();
    await pick("Reviews and profile");
    await pick("Show the live Business Profile");
    await t.until("Bad[2JName");
    expect(t.written.stderr).not.toMatch(/\u001b\[2J|\u202e|\u009b/);
    await t.press("ctrl-c");
    await done;
  });

  test("the rest of the locations are loaded when a filter needs them", async () => {
    answers[LOCATIONS] = (r) =>
      r.fields.next_token
        ? ok({ locations: [saved(101, { name: "Far Cafe" })], next_token: false })
        : ok({ locations: Array.from({ length: 100 }, (_, i) => saved(i + 1)), next_token: "2" });
    const done = open();
    await pick("Falcon Guard");
    await pick("Show a monitored location's changes and figures");
    await t.until("of 100");
    expect(sent(LOCATIONS)).toHaveLength(1);
    await t.press("far");
    await t.until("❯ Far Cafe");
    await t.press("ctrl-c");
    await done;
  });

  test("without saved locations a place ID is typed", async () => {
    answers[LOCATIONS] = () => ok({ locations: [], next_token: false });
    const done = open();
    await pick("Falcon Guard");
    await pick("Show a monitored location's changes and figures");
    await t.until("You have no saved locations.");
    await t.press("enter");
    await t.until("Type an answer first.");
    await t.press("ctrl-c");
    await done;
  });

  test("a list that cannot be read says so, and a key can still be typed", async () => {
    answers[REPORTS] = () => ({ status: 400, body: { code: 400, success: false, message: "Out of order." } });
    const done = open();
    await pick("Reports");
    await pick("Show one report");
    await t.until("❯ scan");
    await t.press("enter");
    await t.until("Out of order.");
    await t.press(KEY, "enter");
    await t.until(`localfalcon reports get ${KEY} --map`);
    await quit(done);
  });

  test("a scan report is picked by name and shown as its map", async () => {
    const done = open();
    await pick("Reports");
    await pick("Show one report");
    await t.until("❯ scan");
    await t.press("enter");
    await pick('Example Cafe "pizza"');
    await t.until(SAME);
    expect(t.shown()).toContain("Rank  1   2   3");
    expect(t.shown()).toContain(`localfalcon reports get ${KEY} --map`);
    await quit(done);
  });

  test("a campaign is picked by name, with its status", async () => {
    const done = open();
    await pick("Campaigns");
    await pick("Show one campaign's results");
    await t.until("❯ Weekly");
    expect(t.shown()).toContain("scheduled");
    await t.press("ctrl-c");
    await done;
  });

  test("a campaign takes several locations", async () => {
    const done = open();
    await pick("Campaigns");
    await pick("Create a campaign, which scans locations and keywords on a schedule");
    await t.until("Name of the campaign");
    await t.press("Weekly", "enter");
    await pick("Example Cafe");
    await t.until("Add another?");
    await t.press("y");
    await t.until("❯ Shop 1");
    await t.press("esc");
    await t.until("Add another?");
    expect(t.shown()).toMatch(/Location +Example Cafe\n/);
    await t.press("y");
    await t.until("❯ Shop 1");
    expect(t.shown()).toMatch(/Name +Weekly\n +Location +Example Cafe\n/);
    await t.press("enter");
    await t.until("Add another?");
    await t.press("enter");
    await t.until("Search terms, separated by commas");
    expect(t.shown()).toMatch(/Location +Example Cafe, Shop 1/);
    await t.press("ctrl-c");
    await done;
  });
});

describe("other commands", () => {
  test("a list shows its table, and options come from one choice", async () => {
    const done = open();
    await pick("Locations");
    await pick("List your saved locations");
    await pick("More options");
    await pick("Query");
    await t.until("Match name, address");
    await t.press("cafe", "enter");
    await pick("All results");
    await t.press("y");
    await pick("All results");
    await t.press("n");
    await pick("Done");
    await pick("Go ahead");
    await t.until("localfalcon locations list --query cafe");
    expect(t.written.stdout).toMatch(/^name +address +place_id +platform\n/);
    expect(await quit(done)).toBe(0);
  });

  test("an optional ID that was picked can be taken away again", async () => {
    const done = open();
    await pick("Reports");
    await pick("List your reports");
    await pick("scan");
    await pick("More options");
    await pick("Location");
    await pick("Example Cafe");
    await pick("Location");
    await pick("Not set");
    await pick("Done");
    await pick("Go ahead");
    await t.until(SAME);
    expect(t.written.stderr).toContain("localfalcon reports list\n");
    await quit(done);
  });

  test("bad input comes back to the answers", async () => {
    const done = open();
    await pick("Locations");
    await pick("Save a business to your locations");
    await t.until("Place ID");
    await t.press("two words", "enter");
    await pick("Go ahead");
    await t.until("Not a valid place ID.");
    await t.until("press enter to go on");
    await t.press("enter");
    await t.until("❯ Go ahead");
    await t.press("esc");
    await t.until("❯ two words");
    await t.press("q", "enter", "ctrl-c");
    expect(await done).toBe(130);
  });

  test("quitting is a success whatever a command returned", async () => {
    answers["/v2/locations/add"] = () => ({ status: 400, body: { code: 400, success: false, message: "No such place." } });
    const done = open();
    await pick("Locations");
    await pick("Save a business to your locations");
    await t.until("Place ID");
    await t.press("nowhere", "enter");
    await pick("Go ahead");
    await t.until("No such place.");
    expect(await quit(done)).toBe(0);
  });

  test("signing out is asked about first", async () => {
    mkdirSync(join(home, ".localfalcon"));
    const file = join(home, ".localfalcon", "config.json");
    writeFileSync(file, JSON.stringify({ apiKey: "test-only-key" }));
    const done = open({ env: { LOCAL_FALCON_API_KEY: undefined } });
    await pick("Account");
    await pick("Delete the stored API key from this computer");
    await t.until("❯ No");
    await t.press("enter");
    await t.until("❯ Delete the stored API key");
    expect(existsSync(file)).toBe(true);
    await t.press("enter");
    await t.until("❯ No");
    await t.press("y");
    await t.until("localfalcon auth logout");
    expect(existsSync(file)).toBe(false);
    await t.until("press enter to go on");
    await t.press("enter");
    await t.until("❯ Sign in");
    await t.press("q");
    expect(await done).toBe(0);
  });

  test("nothing a command left running writes over the menu", async () => {
    let late = () => {};
    const table = commands.map((c) => (c.path.join(" ") !== "account" ? c : { ...c, run: async ({ io }: Parameters<Command["run"]>[0]) => { late = () => { io.err("LATE"); io.out("LATE"); }; } }));
    const done = open({}, table);
    await pick("Account");
    await pick("Show your plan and credits");
    await t.until("press enter to go on");
    late();
    expect(t.shown()).not.toContain("LATE");
    await quit(done);
  });
});

describe("changing a Business Profile", () => {
  const review = (n: number, more: object = {}) => ({ review_id: `rev${n}`, rating: n, reviewer: `Person ${n}`, comment: `Comment ${n}`, date_created: `2026-01-0${n}T10:00:00Z`, reply: false, ...more });
  const reviews = [review(1), review(3), review(2, { reply: "Thanks" })];
  const posts = [
    { post_id: "11", summary: "Old post", state: "LIVE", topic_type: "STANDARD", date_created: "2026-01-01T10:00:00Z" },
    { post_id: "12", summary: "New post", state: "LIVE", topic_type: "STANDARD", date_created: "2026-01-02T10:00:00Z" },
  ];
  beforeEach(() => {
    answers["/v2/gbp/location/"] = () => ok({ title: "Example Cafe", regularHours: { periods: [] } });
    answers["/v2/gbp/reviews/"] = ({ fields }) => ok({ locations: [{ reviews: fields.review_id ? reviews.filter((r) => r.review_id === fields.review_id) : reviews, next_token: false }] });
    answers["/v2/gbp/posts/"] = ({ fields }) => ok({ posts: fields.post_id ? posts.filter((p) => p.post_id === fields.post_id) : posts, next_token: false });
    answers["/v2/gbp/reply-review/"] = ({ fields }) => ok({ count: 1, succeeded: 1, failed: 0, results: [{ review_id: fields.review_id, success: true }] });
    answers["/v2/gbp/update-post/"] = () => ok(posts[1]);
    answers["/v2/gbp/update-hours/"] = () => ok({ title: "Example Cafe" });
  });
  const approve = async () => {
    await t.until("will be:");
    await t.quiet(50);
    await t.until("Continue? [y/N]");
    await t.press("y", "enter");
    await t.until("press enter to go on");
  };

  test("a review is picked, newest first and unanswered marked, and the reply is approved with the usual question", async () => {
    const done = open();
    await pick("Reviews and profile");
    await pick("Reply to a Google review");
    await pick("Example Cafe");
    await t.until("Person 3");
    const rows = t.shown().split("\n").filter((line) => line.includes("Person"));
    expect(rows.map((row) => /Person (\d)/.exec(row)![1])).toEqual(["3", "2", "1"]);
    expect(rows.map((row) => row.includes("unanswered"))).toEqual([true, false, true]);
    await pick("Person 2");
    await t.until("Reply");
    await t.press("Thank you again", "enter");
    await approve();
    expect(sent("/v2/gbp/reply-review/").map((r) => r.fields)).toMatchObject([{ review_id: "rev2", reply: "Thank you again" }]);
    expect(t.shown()).toContain("localfalcon gbp reply rev2 --place-id");
    await quit(done);
  });

  test("a post is picked, and its text starts as it is now", async () => {
    const done = open();
    await pick("Reviews and profile");
    await pick("Change the text, button, event or offer of a post");
    await pick("Example Cafe");
    await pick("Old post");
    await t.until(/❯ Old post$/m);
    await t.press("enter");
    await t.until("Go ahead");
    // Going back to pick another post does not keep the first one's text.
    await t.press("esc");
    await t.until(/❯ Old post$/m);
    await t.press("esc");
    await pick("New post");
    await t.until(/❯ New post$/m);
    await t.press("!", "enter");
    await pick("Go ahead");
    await approve();
    expect(sent("/v2/gbp/update-post/").map((r) => r.fields)).toMatchObject([{ post_id: "12", summary: "New post!" }]);
    await quit(done);
  });

  test("a change to the profile asks what to change before anything can go ahead", async () => {
    answers["/v2/gbp/update-location/"] = () => ok({ title: "Example Cafe" });
    const done = open();
    await pick("Reviews and profile");
    await pick("Change the description, phone, website or other details");
    await pick("Example Cafe");
    await t.until("What do you want to change?");
    expect(t.shown()).not.toContain("Go ahead");
    // With nothing chosen it goes back a question.
    await pick("Done");
    await t.until("Example Cafe");
    await pick("Example Cafe");
    await t.until("What do you want to change?");
    await pick("Website");
    await t.until("Website");
    await t.press("https://new.example.com", "enter");
    await pick("Done");
    await pick("Go ahead");
    await approve();
    expect(sent("/v2/gbp/update-location/")).toHaveLength(1);
    expect(t.shown()).toContain("--website https://new.example.com");
    await quit(done);
  });

  test("hours are read from a file", async () => {
    const file = join(home, "hours.json");
    writeFileSync(file, JSON.stringify({ regular: [{ open_day: "MONDAY", open_time: "09:00", close_day: "MONDAY", close_time: "17:00" }] }));
    const done = open();
    await pick("Reviews and profile");
    await pick("Change the opening hours");
    await pick("Example Cafe");
    await t.until("Path of a JSON file");
    await t.press(file, "enter");
    await approve();
    expect(sent("/v2/gbp/update-hours/")).toHaveLength(1);
    await quit(done);
  });
});

test("answers become the arguments that give them back", async () => {
  const { parseCommand } = await import("./args.js");
  const search = commands.find((c) => c.path.join(" ") === "locations search")!;
  const argv = argvFor(search, { name: { value: "-dash place", shown: "" }, near: { value: "-73.9, 4", shown: "" }, platform: { value: "google", shown: "" } });
  const { args, opts } = parseCommand(search, argv);
  expect(args).toEqual(["-dash place"]);
  expect(opts.near).toBe("-73.9, 4");
  expect(argv).not.toContain("--platform");
});
