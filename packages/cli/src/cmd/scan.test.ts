import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noWaiting } from "../testClock.js";

// External I/O is replaced at the HTTP boundary: no test can reach the live API.
type Request = { path: string; fields: Record<string, string>; query: URLSearchParams };
type Reply = { status?: number; body?: unknown; text?: () => Promise<string> };
type Answer = (request: Request, index: number) => Reply | Promise<Reply>;
const requests: Request[] = [];
const hosts = new Set<string>();
let answers: Record<string, Answer>;
mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { body?: unknown }) => {
    const { hostname, pathname: path, searchParams: query } = new URL(String(url));
    hosts.add(hostname);
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) if (key !== "request_source") fields[key] = String(value);
    }
    const request = { path, fields, query };
    const index = sent(path).length;
    requests.push(request);
    const name = Object.keys(answers).find((prefix) => path.startsWith(prefix));
    if (!name) throw new Error(`unexpected request to ${path}`);
    const { status = 200, body, text } = await answers[name](request, index);
    return { ok: status < 300, status, text: text ?? (async () => JSON.stringify(body)) };
  },
}));
const { commands, run } = await import("../commands.js");
const { suggestion } = await import("../shell.js");
const { testIo } = await import("../testIo.js");
const fields = await import("../fields.js");

const RUN = "/v2/run-scan/";
const SEARCH = "/v2/locations/search";
const LOCATIONS = "/v1/locations/";
const ACCOUNT = "/v2/account";
const REPORTS = "/v1/reports/";

const PLACE = "ChIJexample123abc456";
const KEY = "1a2b3c4d5e6f7a8";
const OTHER = "9f8e7d6c5b4a321";
const THIRD = "0a0b0c0d0e0f0a0";
const report = { report_key: KEY, keyword: "pizza", arp: "3.10", solv: "41.00" };
const saved = { place_id: PLACE, platform: "google", lat: "40.7100000", lng: "-74.0000000" };
const TERMINAL = { stdinTty: true, stdoutTty: true, stderrTty: true };

const ok = (data: unknown): Reply => ({ body: { code: 200, success: true, message: false, data } });
const refused = (status: number, message: string): Reply => ({ status, body: { code: status, success: false, message } });
const processing = (key = KEY): Reply => ({ status: 202, body: { code: 202, success: true, data: { report_key: key, status: "pending" } } });
const dropped = (): never => { throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }); };
/** A request that is never answered, during which the user presses Ctrl-C. */
const interrupted = () => {
  setTimeout(() => process.emit("SIGINT"), 0);
  return new Promise<never>(() => {});
};
/** Time limits come due after a moment, for tests in which nothing else would end the wait. */
const soon = {
  after: (_ms: number, fn: () => void) => {
    const timer = noWaiting.timer(fn, 20);
    return () => clearTimeout(timer);
  },
};
const balance = (credits: number) => ok({ credits: { total_usable_credits: credits } });

function sent(path: string) {
  return requests.filter((r) => r.path.startsWith(path));
}

beforeAll(noWaiting.begin);
afterAll(noWaiting.end);
let listeners: number;
beforeEach(() => {
  listeners = process.listenerCount("SIGINT");
  requests.length = 0;
  answers = {
    [LOCATIONS]: () => ok({ locations: [saved], next_token: false }),
    [ACCOUNT]: () => balance(500),
    [RUN]: () => processing(),
    [REPORTS]: () => ok(report),
  };
});
afterEach(() => {
  expect([...hosts].filter((host) => host !== "api.localfalcon.com")).toEqual([]);
  expect(process.listenerCount("SIGINT")).toBe(listeners);
  // Recharging follows the account's own setting.
  for (const r of requests) expect(r.fields).not.toHaveProperty("block_recharge");
});

async function call(argv: string[], over: Parameters<typeof testIo>[0] = {}) {
  const { io, written } = testIo({ env: { LOCAL_FALCON_API_KEY: "test-only-key" }, ...over });
  const code = await run(argv, io);
  expect(written.stdout + written.stderr).not.toMatch(/_mcp|LocalFalcon/);
  return { code, ...written };
}
const json = (r: { stdout: string }) => JSON.parse(r.stdout);

const scan = (...more: string[]) => ["scan", "run", "--place-id", PLACE, "--keyword", "pizza", "--grid", "9", "--radius", "2", ...more];

describe("scan run", () => {
  test("sends one scan with everything asked for, and prints its key", async () => {
    const r = await call(scan("--yes", "--unit", "km", "--platform", "gaio", "--ai-analysis"));
    expect(r.code).toBe(0);
    expect(json(r)).toEqual({
      report_key: KEY, status: "processing", place_id: PLACE, keyword: "pizza", grid_size: 9, platform: "gaio", credits: 106, approximate: true,
    });
    expect(sent(RUN)).toHaveLength(1);
    expect(sent(RUN)[0].fields).toEqual({
      place_id: PLACE, keyword: "pizza", lat: "40.71", lng: "-74", grid_size: "9", radius: "2",
      measurement: "km", platform: "gaio", ai_analysis: "true", eager: "1",
    });
    expect(r.stderr).toContain("about 106 credits");
    expect(sent(REPORTS)).toHaveLength(0);
  });

  test("a scan that had already finished is complete", async () => {
    answers[RUN] = () => ok(report);
    const r = await call(scan("--yes"));
    expect(r.code).toBe(0);
    expect(json(r)).toMatchObject({ report_key: KEY, status: "complete", credits: 81 });
    expect(json(r)).not.toHaveProperty("approximate");
    expect(sent(RUN)).toHaveLength(1);
  });

  test("a 200 reply with only a key is still processing", async () => {
    answers[RUN] = () => ok({ report_key: KEY });
    expect(json(await call(scan("--yes")))).toMatchObject({ report_key: KEY, status: "processing" });
    expect(sent(RUN)).toHaveLength(1);
  });

  test("the key is on stderr before anything is written to stdout", async () => {
    for (const wait of [[], ["--wait"]]) {
      requests.length = 0;
      let shown = "";
      const marks: string[] = [];
      const r = await call(scan("--yes", ...wait), {
        err: (s) => { shown += s; },
        wentThrough: (what) => { marks.push(what); },
        out: () => {
          expect(shown).toContain(`Scan accepted. Report key: ${KEY}. Do not run it again.`);
          expect(marks).toEqual(["The scan"]);
        },
      });
      expect(r.code).toBe(0);
      expect(shown.includes(`localfalcon reports wait ${KEY}`)).toBe(!wait.length);
      expect(sent(RUN)).toHaveLength(1);
    }
  });

  test("a result that cannot be written says the scan went through", async () => {
    const r = await call(scan("--yes", "--out", join(tmpdir(), "nul-\0-name")));
    expect(r.code).toBe(6);
    expect(json(r)).toMatchObject({ report_key: KEY });
    expect(r.stderr).toContain("Do not run it again");
    expect(sent(RUN)).toHaveLength(1);
  });

  test.each([
    ["--grid", "8"], ["--grid", "1"], ["--grid", "17"], ["--radius", "0.05"], ["--radius", "101"], ["--radius", "two"], ["--radius", "0x10"],
    ["--unit", "m"], ["--platform", "bing"], ["--max-credits", "-1"], ["--max-credits", "1.5"], ["--max-credits", "lots"], ["--max-credits="],
    ["--timeout", "15"], ["--timeout", "25h"], ["--keyword="], ["--place-id", "a b"], ["--lat", "40"], ["--lng", "-74"],
    ["--lat", "91", "--lng", "0"], ["--lat", "0", "--lng", "181"], ["--lat", "north", "--lng", "1"], ["extra"],
  ])("%s %s is bad usage and sends nothing", async (...given) => {
    const r = await call(scan("--yes", ...given));
    expect(r.code).toBe(2);
    expect(requests).toHaveLength(0);
  });

  test.each(["--place-id", "--keyword", "--grid", "--radius"])("%s is required", async (option) => {
    const argv = scan("--yes");
    argv.splice(argv.indexOf(option), 2);
    expect((await call(argv)).code).toBe(2);
    expect(requests).toHaveLength(0);
  });

  test("without a key it exits 3 and sends nothing", async () => {
    expect((await call(scan("--yes"), { env: {} })).code).toBe(3);
    expect(requests).toHaveLength(0);
  });
});

describe("approval", () => {
  test.each([
    ["no option", [], 0, 4],
    ["--yes", ["--yes"], 1, 0],
    ["a limit that is the cost", ["--max-credits", "81"], 1, 0],
    ["a limit below the cost", ["--max-credits", "80"], 0, 4],
    ["a limit below the cost with --yes", ["--yes", "--max-credits", "80"], 0, 4],
    ["a limit of 0 with --yes", ["--yes", "--max-credits", "0"], 0, 4],
    ["an approximate cost over the limit", ["--ai-analysis", "--max-credits", "105"], 0, 4],
    ["an approximate cost within the limit", ["--ai-analysis", "--max-credits", "106"], 1, 0],
  ])("without a terminal: %s", async (_name, options, scans, code) => {
    const r = await call(scan(...options));
    expect(r.code).toBe(code);
    expect(sent(RUN)).toHaveLength(scans);
    if (!scans) expect(r).toMatchObject({ stdout: "" });
  });

  test("a refusal names both options, and the cost is still shown", async () => {
    const r = await call(scan());
    expect(r.stderr).toMatch(/--yes.*--max-credits/s);
    expect(r.stderr).toContain("81 credits");
    expect(r.stderr).toContain("Nothing was sent");
    expect(sent(RUN)).toHaveLength(0);
  });

  test.each([["y", 1], ["YES", 1], [" y ", 1], ["", 0], ["n", 0], ["yep", 0], ["sure", 0]])("answering %p", async (reply, scans) => {
    let shown = "";
    const r = await call(scan(), { ...TERMINAL, err: (s) => { shown += s; }, ask: async () => { expect(shown).toContain("81 credits"); return reply; } });
    expect(r.code).toBe(scans ? 0 : 4);
    expect(sent(RUN)).toHaveLength(scans);
  });

  test.each([
    ["stdin is not a terminal", { ...TERMINAL, stdinTty: false }],
    ["stdout is not a terminal", { ...TERMINAL, stdoutTty: false }],
    ["stderr is not a terminal", { ...TERMINAL, stderrTty: false }],
    ["CI is set", { ...TERMINAL, env: { CI: "true", LOCAL_FALCON_API_KEY: "test-only-key" } }],
  ])("nothing is asked when %s", async (_name, over) => {
    expect((await call(scan(), over)).code).toBe(4);
    expect(sent(RUN)).toHaveLength(0);
  });

  test("a terminal does not ask when an option approves or refuses", async () => {
    expect((await call(scan("--yes"), TERMINAL)).code).toBe(0);
    expect((await call(scan("--max-credits", "81"), TERMINAL)).code).toBe(0);
    expect(sent(RUN)).toHaveLength(2);
    expect((await call(scan("--max-credits", "80"), TERMINAL)).code).toBe(4);
    expect(sent(RUN)).toHaveLength(2);
  });

  test("an unknown cost cannot be held to a limit", async () => {
    const { approve } = await import("../credits.js");
    const { withInterrupt } = await import("../wait.js");
    const ask = (opts: Record<string, string | boolean>) => {
      const { io, written } = testIo({ env: { LOCAL_FALCON_API_KEY: "test-only-key" } });
      return withInterrupt((interrupt) => approve({ args: [], opts, io }, {}, "This run", interrupt)).then(() => written.stderr);
    };
    await expect(ask({ "max-credits": "1000" })).rejects.toMatchObject({ exit: 4, message: expect.stringMatching(/Nothing was sent.*ask the user.*--yes in place of --max-credits/) });
    await expect(ask({ "max-credits": "1000", yes: true })).rejects.toMatchObject({ exit: 4 });
    expect(await ask({ yes: true })).toContain("not known");
  });
});

describe("the balance", () => {
  test("is shown with the cost and what auto recharge may do", async () => {
    const r = await call(scan("--yes"));
    expect(r.stderr).toMatch(/81 credits.*500 credits.*auto recharge/s);
    expect(r.stderr).not.toContain("Warning");
    expect(r.stderr).not.toContain("about");
  });

  test("below the cost is a warning, and the scan is sent", async () => {
    answers[ACCOUNT] = () => balance(80);
    const r = await call(scan("--yes"));
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("Warning");
    expect(sent(RUN)).toHaveLength(1);
  });

  test("that cannot be read is said, and the scan is sent", async () => {
    answers[ACCOUNT] = () => refused(500, "Broken.");
    const r = await call(scan("--yes"));
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("balance could not be read");
    expect(sent(RUN)).toHaveLength(1);
  });

  test("a refused key stops before the scan", async () => {
    answers[ACCOUNT] = () => refused(401, "Invalid API key.");
    expect((await call(scan("--yes"))).code).toBe(3);
    expect(sent(RUN)).toHaveLength(0);
  });
});

describe("coordinates", () => {
  const at = (r: Request) => [r.fields.lat, r.fields.lng];

  test("given on the command line are used without a lookup", async () => {
    expect((await call(scan("--yes", "--lat", "40.5", "--lng", "-73.98"))).code).toBe(0);
    expect(sent(LOCATIONS)).toHaveLength(0);
    expect(at(sent(RUN)[0])).toEqual(["40.5", "-73.98"]);
  });

  test("of zero are sent in a form the API does not take as missing", async () => {
    for (const [lat, lng, expected] of [["0", "9.5", ["0.0", "9.5"]], ["51.5", "-0", ["51.5", "0.0"]], ["0", "0.000", ["0.0", "0.0"]]] as const) {
      requests.length = 0;
      expect((await call(scan("--yes", "--lat", lat, "--lng", lng))).code).toBe(0);
      expect(sent(RUN)).toHaveLength(1);
      expect(at(sent(RUN)[0])).toEqual([...expected]);
    }
    requests.length = 0;
    answers[LOCATIONS] = () => ok({ locations: [{ ...saved, lat: "0.0000000" }] });
    await call(scan("--yes"));
    expect(at(sent(RUN)[0])).toEqual(["0.0", "-74"]);
  });

  test("come from an exact match, on whichever page it is", async () => {
    answers[LOCATIONS] = ({ fields: { next_token } }) =>
      next_token
        ? ok({ locations: [saved], next_token: false })
        : ok({ locations: [{ ...saved, place_id: `${PLACE}7`, lat: "1", lng: "1" }], next_token: "p2" });
    expect((await call(scan("--yes"))).code).toBe(0);
    expect(sent(LOCATIONS).map((r) => r.fields)).toEqual([
      { query: PLACE, limit: "100" },
      { query: PLACE, limit: "100", next_token: "p2" },
    ]);
    expect(at(sent(RUN)[0])).toEqual(["40.71", "-74"]);
  });

  test("are searched for by a part of the place ID that the API can match", async () => {
    const id = "ChIJabc-9_defGHI456jkl";
    answers[LOCATIONS] = () => ok({ locations: [{ ...saved, place_id: id }], next_token: false });
    expect((await call(["scan", "run", "--place-id", id, "--keyword", "pizza", "--grid", "3", "--radius", "1", "--yes"])).code).toBe(0);
    expect(sent(LOCATIONS).map((r) => r.fields.query)).toEqual(["defGHI456jkl"]);
    expect(sent(RUN)[0].fields.place_id).toBe(id);
  });

  test("of a place that is not saved are not looked for on every page", async () => {
    answers[LOCATIONS] = () => ok({ locations: [{ ...saved, place_id: "ChIJother00000000" }], next_token: `p${sent(LOCATIONS).length}` });
    expect((await call(scan("--yes"))).code).toBe(2);
    expect(sent(LOCATIONS)).toHaveLength(1);
    expect(sent(RUN)).toHaveLength(0);
  });

  test.each([["google", "40.71"], ["gaio", "40.71"], ["apple", "50"]])("prefer the entry for %s", async (platform, lat) => {
    const apple = { ...saved, platform: "apple", lat: "50" };
    for (const locations of [[apple, saved], [saved, apple]]) {
      requests.length = 0;
      answers[LOCATIONS] = () => ok({ locations });
      await call(scan("--yes", "--platform", platform));
      expect(sent(RUN)).toHaveLength(1);
      expect(sent(RUN)[0].fields.lat).toBe(lat);
    }
  });

  test("an entry for another platform is used when it is the only one", async () => {
    await call(scan("--yes", "--platform", "apple"));
    expect(sent(RUN)).toHaveLength(1);
  });

  test.each([
    ["not saved", []],
    ["saved under a similar ID", [{ ...saved, place_id: PLACE.toLowerCase() }]],
    ["saved without coordinates", [{ ...saved, lat: null, lng: null }]],
    ["saved with empty coordinates", [{ ...saved, lat: "", lng: "" }]],
    ["saved with one coordinate", [{ ...saved, lng: undefined }]],
    ["saved at 0,0", [{ ...saved, lat: "0.0000000", lng: "0.0000000" }]],
    ["saved out of range", [{ ...saved, lat: "140" }]],
  ])("a place that is %s exits 2 and names locations add", async (_name, locations) => {
    answers[LOCATIONS] = () => ok({ locations, next_token: false });
    const r = await call(scan("--yes"));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("localfalcon locations add");
    expect(sent(RUN)).toHaveLength(0);
  });

  test("a failed or repeated lookup sends no scan", async () => {
    answers[LOCATIONS] = () => refused(500, "Broken.");
    expect((await call(scan("--yes"))).code).toBe(1);
    answers[LOCATIONS] = () => ok({ locations: [{ ...saved, place_id: `${PLACE}7` }], next_token: "same" });
    expect((await call(scan("--yes"))).code).toBe(1);
    answers[LOCATIONS] = () => refused(401, "Invalid API key.");
    expect((await call(scan("--yes"))).code).toBe(3);
    expect(sent(RUN)).toHaveLength(0);
  });
});

describe("a scan that fails", () => {
  test.each<[string, Answer, number]>([
    ["a dropped connection", dropped, 5],
    ["a timeout", () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); }, 5],
    ["a server error", () => refused(500, "Broken."), 5],
    ["a refusal that does not say why", () => ({ body: { code: 200, success: false, message: false } }), 5],
    ["an accepted reply without a key", () => ({ status: 202, body: { code: 202, success: true, data: {} } }), 5],
    ["too few credits", () => ({ body: { code: 200, success: false, message: "User does not have enough credits to run this scan." } }), 4],
    ["too many requests", () => refused(429, "Too many requests."), 1],
    ["a refused place", () => refused(403, "Not a saved location."), 1],
  ])("%s", async (_name, answer, code) => {
    answers[RUN] = answer;
    const r = await call(scan("--yes", "--wait"));
    expect(r).toMatchObject({ code, stdout: "" });
    expect(sent(RUN)).toHaveLength(1);
    if (code === 5) {
      expect(r.stderr).toContain("Do not run it again");
      expect(r.stderr).toContain(`localfalcon reports list --place-id ${PLACE}`);
      expect(r.stderr).toMatch(/does not appear in that list until it finishes.*several minutes.*empty list does not mean/);
      expect(r.stderr).toContain("localfalcon account");
    }
  });
});

describe("scan run --wait", () => {
  test("prints the finished report with the summary fields", async () => {
    answers[REPORTS] = (_r, n) => (n < 3 ? processing() : ok(report));
    const r = await call(scan("--yes", "--wait"));
    expect(r.code).toBe(0);
    expect(json(r)).toEqual(report);
    expect(sent(RUN)).toHaveLength(1);
    expect(sent(REPORTS)).toHaveLength(4);
    expect(sent(REPORTS)[0].query.get("fieldmask")).toBe(fields.REPORT_SUMMARY_FIELDMASK);
    expect(r.stderr.match(/Waiting/g)).toHaveLength(1);
    expect(r.stderr).toContain(KEY);
  });

  test("field warnings about the summary are left out", async () => {
    answers[REPORTS] = () => ({ body: { code: 200, success: true, data: report, field_mask_warnings: { exceptions: ["nope"] } } });
    const r = await call(scan("--yes", "--wait"));
    expect(json(r)).toEqual(report);
    expect(r.stderr).not.toContain("nope");
    expect(sent(RUN)).toHaveLength(1);
  });

  const stillRunning = (r: { code: number; stdout: string; stderr: string }) => {
    expect(r.code).toBe(7);
    expect(json(r)).toEqual({ report_key: KEY, status: "processing" });
    expect(r.stderr).toContain("still running");
    expect(r.stderr).toContain("costs nothing");
    expect(r.stderr).toContain("Do not run the scan again");
    expect(r.stderr).toContain(`localfalcon reports wait ${KEY}`);
    expect(sent(RUN)).toHaveLength(1);
  };

  test("at the limit it exits 7 with the key", async () => {
    answers[REPORTS] = () => processing();
    const { io } = testIo();
    stillRunning(await call(scan("--yes", "--wait", "--timeout", "2m"), { now: io.now, sleep: io.sleep }));
    expect(io.now()).toBe(120_000);
  });

  test("Ctrl-C exits 7 with the key", async () => {
    answers[REPORTS] = interrupted;
    stillRunning(await call(scan("--yes", "--wait")));
  });

  test("Ctrl-C between two checks exits 7 with the key", async () => {
    answers[REPORTS] = () => processing();
    stillRunning(await call(scan("--yes", "--wait"), { sleep: interrupted }));
  });

  test("a key that --out cannot write is printed, and the exit code stays 7", async () => {
    answers[REPORTS] = () => processing();
    stillRunning(await call(scan("--yes", "--wait", "--out", join(tmpdir(), "nul-\0-name"))));
  });

  test("failed checks do not end the wait", async () => {
    answers[REPORTS] = (_r, n) => (n === 0 ? refused(404, "No such report.") : n === 1 ? ok({}) : n === 2 ? dropped() : ok(report));
    const r = await call(scan("--yes", "--wait"));
    expect(r.code).toBe(0);
    expect(json(r)).toEqual(report);
    expect(sent(RUN)).toHaveLength(1);
  });

  test("a refused key ends it, and the scan's key is not lost", async () => {
    answers[REPORTS] = () => refused(401, "Invalid API key.");
    const r = await call(scan("--yes", "--wait"));
    expect(r.code).toBe(3);
    expect(json(r)).toEqual({ report_key: KEY, status: "processing" });
    expect(r.stderr).toContain("Do not run the scan again");
    expect(sent(REPORTS)).toHaveLength(1);
    expect(sent(RUN)).toHaveLength(1);
  });

  test("a report that is not found is still waited for", async () => {
    answers[REPORTS] = (_r, n) => (n < 15 ? refused(404, "No such report.") : ok(report));
    const r = await call(scan("--yes", "--wait"));
    expect(r.code).toBe(0);
    expect(json(r)).toEqual(report);
    answers[REPORTS] = () => refused(404, "No such report.");
    requests.length = 0;
    stillRunning(await call(scan("--yes", "--wait")));
  });

  test("a reply that never comes does not outlast the limit", async () => {
    answers[REPORTS] = () => new Promise(() => {});
    stillRunning(await call(scan("--yes", "--wait"), soon));
  });

  test("a terminal gets one line that is kept up to date", async () => {
    answers[REPORTS] = (_r, n) => (n < 3 ? processing() : ok(report));
    const r = await call(scan("--yes", "--wait"), TERMINAL);
    expect(r.stderr).toMatch(/\r\S Scanning… 0:00\r +\r/);
    expect(r.stderr).not.toContain("Waiting for");
    expect(r.stdout).not.toContain("Scanning");
  });
});

const points = [0, 1, 2].flatMap((y) =>
  [0, 1, 2].map((x) => ({ lat: (40.75 - y * 0.02).toFixed(7), lng: (-74.05 + x * 0.03).toFixed(7), rank: y * 3 + x + 1 })),
);
const mapped = {
  ...report, platform: "google", grid_size: "3", radius: "2", measurement: "mi", location: { name: "Corner Pizza" },
  ai_place_id: "ai-1", data_points: [...points].reverse(), public_url: "https://www.localfalcon.com/reports/view/1a2b3c4d5e6f7a8",
};
const MAP_ROWS = " 1   2   3\n 4   5   6\n 7   8   9\n";
const { data_points: _points, ai_place_id: _aiPlaceId, ...summaryOnly } = mapped;

describe("reports get --map", () => {
  const get = (...more: string[]) => ["reports", "get", KEY, "--map", ...more];
  beforeEach(() => {
    answers[REPORTS] = () => ok(mapped);
  });

  test("draws the map, asking only for what it needs", async () => {
    const r = await call(get(), TERMINAL);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Corner Pizza");
    expect(r.stdout).toContain(MAP_ROWS);
    expect(r.stdout).not.toMatch(/\u001b|report_key/);
    expect(r.stderr).toBe("");
    expect(sent(REPORTS)).toHaveLength(1);
    expect(sent(REPORTS)[0].query.get("fieldmask")).toBe(fields.MAP_FIELDMASK);
    expect(fields.MAP_FIELDMASK.split(",")).toEqual([...fields.REPORT_SUMMARY_FIELDMASK.split(","), "ai_place_id", "data_points"]);
    expect(r.stdout.endsWith(`\n${mapped.public_url}\n`)).toBe(true);
  });

  test("--format table draws it through a pipe, without colour", async () => {
    const r = await call(get("--format", "table"), { env: { LOCAL_FALCON_API_KEY: "test-only-key", COLORTERM: "truecolor" } });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(MAP_ROWS);
    expect(r.stdout).not.toContain("\u001b");
  });

  test.each<[string, Record<string, string>, string]>([
    ["COLORTERM=truecolor", { COLORTERM: "truecolor" }, "[48;2;"],
    ["COLORTERM=24bit", { COLORTERM: "24bit" }, "[48;2;"],
    ["Windows Terminal", { WT_SESSION: "1" }, "[48;2;"],
    ["neither", {}, "[48;5;"],
  ])("a colour terminal with %s", async (_name, env, code) => {
    const r = await call(get(), { ...TERMINAL, color: true, env: { LOCAL_FALCON_API_KEY: "test-only-key", ...env } });
    expect(r.stdout).toContain(code);
  });

  test("--format table --out writes the map to the file, without colour", async () => {
    const path = join(tmpdir(), `rank-map-${process.pid}.txt`);
    const r = await call(get("--format", "table", "--out", path), { ...TERMINAL, color: true, columns: 4 });
    const written = await Bun.file(path).text();
    await Bun.file(path).delete();
    expect(r).toMatchObject({ code: 0, stdout: "" });
    expect(written).toContain(MAP_ROWS);
    expect(written).not.toContain("\u001b");
  });

  test.each<[string, string[], Parameters<typeof testIo>[0]]>([
    ["--json", ["--json"], TERMINAL],
    ["--format json", ["--format", "json"], TERMINAL],
    ["--format csv", ["--format", "csv"], TERMINAL],
    ["a pipe", [], {}],
    ["--out", ["--out", join(tmpdir(), "never-written")], TERMINAL],
    ["--fields", ["--fields", "keyword"], TERMINAL],
    ["--full", ["--full"], TERMINAL],
    ["--type trend", ["--type", "trend"], TERMINAL],
  ])("with %s is bad usage and asks for nothing", async (_name, more, over) => {
    const r = await call(get(...more), over);
    expect(r).toMatchObject({ code: 2, stdout: "" });
    expect(requests).toHaveLength(0);
  });

  test("a map that cannot be drawn leaves the report, without its grid points", async () => {
    answers[REPORTS] = () => ok({ ...mapped, data_points: points.slice(1) });
    const r = await call(get(), TERMINAL);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual(summaryOnly);
    expect(r.stderr).toContain("cannot be drawn");
  });

  test("a report that is processing exits 7", async () => {
    answers[REPORTS] = () => processing();
    const r = await call(get(), TERMINAL);
    expect(r.code).toBe(7);
    expect(json(r)).toEqual({ report_key: KEY, status: "processing" });
  });

  test("without --map the report is as before", async () => {
    const r = await call(["reports", "get", KEY], TERMINAL);
    expect(sent(REPORTS)[0].query.get("fieldmask")).toBe(fields.REPORT_SUMMARY_FIELDMASK);
    expect(r.stdout).toStartWith("{");
  });
});

describe("scan run --wait and the map", () => {
  const wait = (...more: string[]) => scan("--yes", "--wait", ...more);
  beforeEach(() => {
    answers[REPORTS] = () => ok(mapped);
  });

  test("a terminal gets the map", async () => {
    const r = await call(wait(), TERMINAL);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(MAP_ROWS);
    expect(r.stdout.endsWith(`\n${mapped.public_url}\n`)).toBe(true);
    expect(sent(REPORTS)[0].query.get("fieldmask")).toBe(fields.MAP_FIELDMASK);
    expect(sent(RUN)).toHaveLength(1);
  });

  test.each<[string, string[], Parameters<typeof testIo>[0]]>([
    ["a pipe", [], {}],
    ["--json", ["--json"], TERMINAL],
    ["--format table", ["--format", "table"], TERMINAL],
  ])("with %s the output is the report", async (_name, more, over) => {
    answers[REPORTS] = () => ok(report);
    const r = await call(wait(...more), over);
    expect(json(r)).toEqual(report);
    expect(sent(REPORTS)[0].query.get("fieldmask")).toBe(fields.REPORT_SUMMARY_FIELDMASK);
  });

  test("a map that cannot be drawn leaves the report", async () => {
    answers[REPORTS] = () => ok({ ...mapped, data_points: [null] });
    const r = await call(wait(), TERMINAL);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual(summaryOnly);
    expect(r.stderr).toContain("The report is shown instead.");
  });

  test("a map that cannot be written still says the scan went through", async () => {
    let failed = false;
    let printed = "";
    const r = await call(wait(), {
      ...TERMINAL,
      out: (s) => { if (!failed) { failed = true; throw new Error("no room"); } printed += s; },
    });
    expect(r.code).toBe(6);
    expect(r.stderr).toContain("Do not run it again");
    expect(printed).toBe("");
  });
});

describe("Ctrl-C before the scan is sent", () => {
  test.each([["the lookup", LOCATIONS], ["the balance", ACCOUNT]])("during %s exits 4", async (_name, path) => {
    answers[path] = interrupted;
    const r = await call(scan("--yes"));
    expect(r).toMatchObject({ code: 4, stdout: "" });
    expect(r.stderr).toContain("Nothing was sent");
    expect(sent(RUN)).toHaveLength(0);
  });

  test("a lookup that is answered afterwards sends nothing", async () => {
    let finish = () => {};
    answers[LOCATIONS] = () => {
      setTimeout(() => process.emit("SIGINT"), 0);
      return new Promise((resolve) => { finish = () => resolve(ok({ locations: [saved] })); });
    };
    expect((await call(scan("--yes"))).code).toBe(4);
    finish();
    await new Promise((resolve) => noWaiting.timer(resolve, 20));
    expect(sent(RUN)).toHaveLength(0);
  });

  test("between two steps exits 4", async () => {
    const press = () => void process.emit("SIGINT");
    // While the cost is being shown, after the last thing that is waited for.
    const shown = await call(scan("--yes"), { err: (s) => { if (s.includes("81 credits")) press(); } });
    expect(shown.code).toBe(4);
    const answered = await call(scan(), { ...TERMINAL, ask: async () => { press(); return "y"; } });
    expect(answered.code).toBe(4);
    expect(answered.stderr).toContain("Nothing was sent");
    expect(sent(RUN)).toHaveLength(0);
  });

  test("at the question exits 4", async () => {
    const { CliError } = await import("../errors.js");
    for (const ask of [async () => { throw new CliError("Cancelled.", 4); }, interrupted]) {
      const r = await call(scan(), { ...TERMINAL, ask });
      expect(r.code).toBe(4);
      expect(r.stderr).toContain("Nothing was sent");
    }
    expect(sent(RUN)).toHaveLength(0);
  });
});

test("Ctrl-C while the scan is being sent is an unknown outcome", async () => {
  answers[RUN] = interrupted;
  const r = await call(scan("--yes", "--wait"), soon);
  expect(r).toMatchObject({ code: 5, stdout: "" });
  expect(r.stderr).toContain("empty list does not mean");
  expect(r.stderr).toContain("may have gone through");
  expect(r.stderr).toContain(`localfalcon reports list --place-id ${PLACE}`);
  expect(sent(RUN)).toHaveLength(1);
});

test("a reply that stops after its headers is an unknown outcome", async () => {
  answers[RUN] = () => ({ text: () => new Promise(() => {}) });
  const limits: number[] = [];
  const r = await call(scan("--yes"), { after: (ms, fn) => { limits.push(ms); return soon.after(ms, fn); } });
  expect(r).toMatchObject({ code: 5, stdout: "" });
  expect(limits).toEqual([60_000]);
  expect(sent(RUN)).toHaveLength(1);
});

describe("a reply just after Ctrl-C", () => {
  const late = (reply: () => Reply): Answer => () => {
    process.emit("SIGINT");
    return new Promise((resolve) => noWaiting.timer(() => resolve(reply()), 2));
  };

  test.each([[[]], [["--wait"]]])("with a key exits 7 and prints it %p", async (more) => {
    answers[RUN] = late(() => processing());
    const r = await call(scan("--yes", ...more), soon);
    expect(r.code).toBe(7);
    expect(json(r)).toEqual({ report_key: KEY, status: "processing" });
    expect(r.stderr).toContain(`localfalcon reports wait ${KEY}`);
    expect(sent(RUN)).toHaveLength(1);
    expect(sent(REPORTS)).toHaveLength(0);
  });

  test.each<[string, () => Reply, number]>([
    ["Not a saved location.", () => refused(403, "Not a saved location."), 1],
    ["You do not have enough credits.", () => refused(400, "You do not have enough credits."), 4],
  ])("that refuses it gives the reason: %s", async (reason, reply, code) => {
    answers[RUN] = late(reply);
    expect(await call(scan("--yes"), soon)).toEqual({ code, stdout: "", stderr: expect.stringContaining(`\n${reason}\n`) });
    expect(sent(RUN)).toHaveLength(1);
  });

  test("without a key exits 5", async () => {
    answers[RUN] = late(() => refused(500, "Broken."));
    expect(await call(scan("--yes"), soon)).toMatchObject({ code: 5, stdout: "" });
    expect(sent(RUN)).toHaveLength(1);
  });
});

test("a place ID that a shell would act on is quoted in what is suggested, or left out", async () => {
  const place = "a;b'c";
  const argv = (id: string) => ["scan", "run", "--place-id", id, "--keyword", "pizza", "--grid", "9", "--radius", "2", "--yes"];
  answers[LOCATIONS] = () => ok({ locations: [], next_token: false });
  expect((await call(argv(place))).stderr).toContain(`save it with: ${suggestion("locations add", place)}\n`);
  answers[RUN] = dropped;
  expect((await call([...argv(place), "--lat", "1", "--lng", "2"])).stderr).toContain(`"${suggestion("reports list", "--place-id", place)}"`);
  expect(suggestion("reports list", "--place-id", place)).toMatch(/--place-id 'a;b'/);
});

describe("scan estimate", () => {
  test("gives the cost without a key or a request", async () => {
    const r = await call(["scan", "estimate", "--grid", "9"], { env: {} });
    expect(r.code).toBe(0);
    expect(json(r)).toEqual({ credits: 81, approximate: false, grid_size: 9, ai_analysis: false });
    expect(json(await call(["scan", "estimate", "--grid", "9", "--ai-analysis"]))).toMatchObject({ credits: 106, approximate: true });
    expect(requests).toHaveLength(0);
  });

  test("takes the options of scan run, checks them, and sends nothing", async () => {
    const estimate = (...more: string[]) => call(["scan", "estimate", ...scan("--yes", "--wait", ...more).slice(2)]);
    expect((await estimate("--max-credits", "5", "--lat", "1", "--lng", "2", "--timeout", "5m")).code).toBe(0);
    expect((await estimate("--radius", "200")).code).toBe(2);
    expect((await estimate("--lat", "1")).code).toBe(2);
    expect(requests).toHaveLength(0);
  });
});

describe("reports wait", () => {
  const byKey = (replies: Record<string, Answer>): Answer => (r, n) => replies[r.path.slice(REPORTS.length)](r, n);

  test("one key prints one report", async () => {
    answers[REPORTS] = (_r, n) => (n < 2 ? processing() : ok(report));
    const r = await call(["reports", "wait", KEY]);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual(report);
    expect(requests.every((q) => q.path.startsWith(REPORTS))).toBe(true);
  });

  test("several keys print a list in the order given, and finished ones are read once", async () => {
    let checks = 0;
    answers[REPORTS] = byKey({
      [OTHER]: () => ok({ ...report, report_key: OTHER }),
      [KEY]: () => (checks++ < 2 ? processing() : ok(report)),
    });
    const r = await call(["reports", "wait", KEY, OTHER, KEY]);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual([report, { ...report, report_key: OTHER }]);
    expect(sent(REPORTS + OTHER)).toHaveLength(1);
  });

  test("a report still processing at the limit exits 7 and only that key is named", async () => {
    answers[REPORTS] = byKey({ [KEY]: () => ok(report), [OTHER]: () => processing(OTHER), [THIRD]: () => refused(403, "No such report.") });
    const r = await call(["reports", "wait", KEY, OTHER, THIRD, "--timeout", "1m"]);
    expect(r.code).toBe(7);
    expect(json(r)).toEqual([
      report,
      { report_key: OTHER, status: "processing" },
      { report_key: THIRD, status: "unreadable", error: "No such report." },
    ]);
    // A refused report is not a missing one.
    expect(r.stderr).toContain(`localfalcon reports wait ${OTHER}\n`);
    expect(r.stderr).toContain("No such report.");
  });

  test("one that cannot be read while another can exits 6", async () => {
    answers[REPORTS] = byKey({ [KEY]: () => ok(report), [OTHER]: () => refused(404, "No such report.") });
    const r = await call(["reports", "wait", KEY, OTHER, "--timeout", "1m"]);
    expect(r.code).toBe(6);
    expect(json(r)).toEqual([report, { report_key: OTHER, status: "not_found" }]);
  });

  test("none that can be read exits 1", async () => {
    answers[REPORTS] = () => refused(404, "No such report.");
    expect(await call(["reports", "wait", KEY, "--timeout", "1m"])).toMatchObject({ code: 1, stdout: "" });
    expect(await call(["reports", "wait", KEY, OTHER, "--timeout", "1m"])).toMatchObject({ code: 1, stdout: "" });
  });

  test("a key that is only ever not found is given up after a minute", async () => {
    answers[REPORTS] = (_r, n) => (n === 1 ? dropped() : refused(404, "No such report."));
    const { io } = testIo();
    const r = await call(["reports", "wait", KEY], { now: io.now, sleep: io.sleep });
    expect(r).toMatchObject({ code: 1, stdout: "" });
    expect(r.stderr).toContain(`Report ${KEY} was not found. Check the key.`);
    expect(io.now()).toBeGreaterThanOrEqual(60_000);
    expect(io.now()).toBeLessThan(90_000);
  });

  test.each<[string, () => Reply]>([["a server error", () => refused(500, "Broken.")], ["a dropped connection", dropped]])(
    "the minute of not being found starts again after %s",
    async (_name, answer) => {
      const time = testIo().io;
      let failedAt = 0;
      answers[REPORTS] = () => {
        if (time.now() < 50_000 || (failedAt && time.now() > failedAt)) return refused(404, "No such report.");
        failedAt = time.now(); // The whole check fails, with every try in it.
        return answer();
      };
      const r = await call(["reports", "wait", KEY], { now: time.now, sleep: time.sleep });
      expect(r).toMatchObject({ code: 1, stdout: "" });
      expect(time.now() - failedAt).toBeGreaterThanOrEqual(60_000);
      expect(time.now() - failedAt).toBeLessThan(110_000);
    },
  );

  test("a report first not found after a minute is still given one", async () => {
    const time = testIo().io;
    answers[REPORTS] = () => (time.now() < 90_000 ? refused(500, "Broken.") : refused(404, "No such report."));
    await call(["reports", "wait", KEY], { now: time.now, sleep: time.sleep });
    expect(time.now()).toBeGreaterThanOrEqual(150_000);
    expect(time.now()).toBeLessThan(200_000);
  });

  test("a last check that failed another way is not called not found", async () => {
    answers[REPORTS] = (_r, n) => (n < 2 ? refused(404, "No such report.") : refused(403, "Not yours."));
    expect((await call(["reports", "wait", KEY, "--timeout", "1m"])).stderr).toContain("could not be read. Not yours.");
  });

  test("help says when it prints a list", async () => {
    expect((await call(["reports", "wait", "--help"])).stdout).toMatch(/One key gives that report\. Several keys give a list/);
  });

  test("the others are still waited for", async () => {
    let checks = 0;
    answers[REPORTS] = byKey({ [KEY]: () => refused(404, "No such report."), [OTHER]: () => (checks++ < 12 ? processing(OTHER) : ok({ ...report, report_key: OTHER })) });
    const r = await call(["reports", "wait", KEY, OTHER]);
    expect(r.code).toBe(6);
    expect(json(r)).toEqual([{ report_key: KEY, status: "not_found" }, { ...report, report_key: OTHER }]);
    expect(sent(REPORTS + KEY).length).toBeLessThan(sent(REPORTS + OTHER).length);
  });

  test("a key seen processing is waited for, even when it is not found later", async () => {
    answers[REPORTS] = (_r, n) => (n === 0 ? processing() : n < 15 ? refused(404, "No such report.") : ok(report));
    const r = await call(["reports", "wait", KEY]);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual(report);
  });

  test("Ctrl-C does not call a key that was not found still running", async () => {
    answers[REPORTS] = byKey({ [KEY]: () => refused(404, "No such report."), [OTHER]: () => processing(OTHER) });
    const one = await call(["reports", "wait", KEY], { sleep: interrupted });
    expect(one).toMatchObject({ code: 1, stdout: "" });
    expect(one.stderr).not.toContain("still running");
    const two = await call(["reports", "wait", KEY, OTHER], { sleep: interrupted });
    expect(two.code).toBe(7);
    expect(json(two)).toEqual([{ report_key: KEY, status: "not_found" }, { report_key: OTHER, status: "processing" }]);
    expect(two.stderr).toContain(`localfalcon reports wait ${OTHER}\n`);
  });

  test("a refused key still prints the reports already read", async () => {
    let checks = 0;
    answers[REPORTS] = byKey({ [KEY]: () => ok(report), [OTHER]: () => (checks++ ? refused(401, "Invalid API key.") : processing(OTHER)) });
    const r = await call(["reports", "wait", KEY, OTHER]);
    expect(r.code).toBe(3);
    expect(json(r)).toEqual([report, { report_key: OTHER, status: "processing" }]);
    expect(r.stderr).toContain("Invalid API key.");
  });

  test("a report seen processing is not unreadable because the last check failed", async () => {
    answers[REPORTS] = (_r, n) => (n === 0 ? processing() : dropped());
    const r = await call(["reports", "wait", KEY, "--timeout", "1m"]);
    expect(r.code).toBe(7);
    expect(json(r)).toEqual({ report_key: KEY, status: "processing" });
  });

  test("Ctrl-C exits 7 with what is known", async () => {
    answers[REPORTS] = interrupted;
    const r = await call(["reports", "wait", KEY]);
    expect(r.code).toBe(7);
    expect(json(r)).toEqual({ report_key: KEY, status: "processing" });
  });

  test("a refused key stops at once", async () => {
    answers[REPORTS] = () => refused(401, "Invalid API key.");
    expect((await call(["reports", "wait", KEY])).code).toBe(3);
    expect(requests).toHaveLength(1);
  });

  test.each([[[]], [["../account"]], [[KEY, "a/b"]], [[KEY, "--timeout", "0m"]], [[KEY, "--type", "trend"]]])("%p is bad usage", async (more) => {
    expect((await call(["reports", "wait", ...more])).code).toBe(2);
    expect(requests).toHaveLength(0);
  });
});

describe("locations search", () => {
  const found = [{ place_id: PLACE, name: "Cafe", address: "1 Main St", rating: "4.5" }];
  const search = (...more: string[]) => ["locations", "search", "Example Cafe", ...more];
  const returns = (more: object) => { answers[SEARCH] = () => ok({ count: 1, true_count: 1, results: found, ...more }); };
  beforeEach(() => returns({ credits_used: 2 }));

  test("sends one search and prints the matches", async () => {
    const r = await call(search("--near", "Boston, MA", "--platform", "apple", "--yes"));
    expect(r.code).toBe(0);
    expect(json(r)).toEqual(found);
    expect(sent(SEARCH).map((q) => q.fields)).toEqual([{ term: "Example Cafe", platform: "apple", proximity: "Boston, MA" }]);
    expect(r.stderr).toContain("up to 2 credits");
    expect(r.stderr).toContain("This search used 2 credits.");
    expect(r.stderr).not.toContain("Free searches left");
  });

  test("says it was accepted before anything is written to stdout", async () => {
    let shown = "";
    const marks: string[] = [];
    await call(search("--yes"), {
      err: (s) => { shown += s; },
      wentThrough: (what) => { marks.push(what); },
      out: () => {
        expect(shown).toContain("Search accepted. Do not run it again.");
        expect(marks).toEqual(["The search"]);
      },
    });
    expect(marks).toHaveLength(1);
    expect(sent(SEARCH)).toHaveLength(1);
  });

  test("Ctrl-C between two steps sends nothing", async () => {
    const r = await call(search("--yes"), { err: (s) => { if (s.includes("up to 2")) process.emit("SIGINT"); } });
    expect(r.code).toBe(4);
    expect(sent(SEARCH)).toHaveLength(0);
  });

  test("shows what a free search used and how many are left", async () => {
    returns({ credits_used: 0, free_searches_left: 3 });
    const r = await call(search("--max-credits", "2"));
    expect(r.stderr).toContain("This search used 0 credits. Free searches left: 3.");
  });

  test("says when the reply does not give the cost", async () => {
    returns({ credits_used: "?" });
    expect((await call(search("--yes"))).stderr).toContain("did not say");
  });

  test("says when matches were left out because they are saved", async () => {
    returns({ count: 0, true_count: 2, results: [], credits_used: 2 });
    const r = await call(search("--yes"));
    expect(r.code).toBe(0);
    expect(json(r)).toEqual([]);
    expect(r.stderr).toMatch(/2 matches .*already saved.*localfalcon locations list/);
  });

  test.each([[[], 4], [["--max-credits", "1"], 4], [["--max-credits", "1", "--yes"], 4], [["--near=", "--yes"], 2], [["--platform", "bing", "--yes"], 2]])(
    "%p exits %d and searches nothing",
    async (more, code) => {
      expect((await call(search(...more))).code).toBe(code);
      expect(sent(SEARCH)).toHaveLength(0);
    },
  );

  test("needs a name", async () => {
    expect((await call(["locations", "search", "--yes"])).code).toBe(2);
    expect(requests).toHaveLength(0);
  });

  test.each<[string, Answer]>([
    ["a dropped connection", dropped],
    ["Ctrl-C", interrupted],
    ["a reply without a list", () => ok({ credits_used: 2 })],
  ])("%s is an unknown outcome, sent once", async (_name, answer) => {
    answers[SEARCH] = answer;
    const r = await call(search("--yes"));
    expect(r).toMatchObject({ code: 5, stdout: "" });
    expect(r.stderr).not.toContain("accepted");
    expect(sent(SEARCH)).toHaveLength(1);
  });

  test("can be written as CSV", async () => {
    const r = await call(search("--yes", "--format", "csv"));
    expect(r.stdout).toBe(`name,address,place_id\r\nCafe,1 Main St,${PLACE}\r\n`);
  });
});

test("the examples of commands that wait or use credits are accepted", async () => {
  answers[SEARCH] = () => ok({ count: 0, results: [] });
  answers[REPORTS] = (r) => ok({ ...report, report_key: r.path.slice(REPORTS.length) });
  const mine = commands.filter((c) => c.path[0] !== "campaigns" && (c.credits || c.path[0] === "scan" || c.path[1] === "wait"));
  expect(mine.map((c) => c.path.join(" ")).sort()).toEqual(["locations search", "reports wait", "scan estimate", "scan run"]);
  for (const command of mine) {
    for (const example of command.examples) {
      const argv = example.match(/"[^"]*"|\S+/g)!.slice(1).map((word) => word.replaceAll('"', ""));
      expect([example, (await call(argv, { ...TERMINAL, ask: async () => "y" })).code]).toEqual([example, 0]);
    }
  }
});

test("scan run --help says what --max-credits limits", async () => {
  const r = await call(["scan", "run", "--help"]);
  expect(r.stdout).toMatch(/--max-credits.*not.*recharge/);
});

test("the warning not to run a scan again is left out only for someone watching it finish", async () => {
  const WARNING = "Do not run it again.";
  const accepted = async (argv: string[], over: Parameters<typeof testIo>[0]) => {
    const r = await call(scan("--yes", ...argv), over);
    return /Scan accepted.*/.exec(r.stderr)![0];
  };
  expect(await accepted(["--wait"], TERMINAL)).not.toContain(WARNING);
  expect(await accepted([], TERMINAL)).toContain(WARNING);
  expect(await accepted(["--wait"], { ...TERMINAL, stderrTty: false })).toContain(WARNING);
  expect(await accepted(["--wait"], {})).toContain(WARNING);
  expect(await accepted(["--wait"], { ...TERMINAL, stdinTty: false })).toContain(WARNING);
  expect(await accepted(["--wait"], { ...TERMINAL, env: { CI: "true", LOCAL_FALCON_API_KEY: "test-only-key" } })).toContain(WARNING);
});

test("counts of 1,000 credits and more are easy to read", async () => {
  answers[ACCOUNT] = () => balance(1_234_567);
  expect((await call(scan("--yes"))).stderr).toContain("Your balance is 1,234,567 credits.");
});
