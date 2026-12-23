import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noWaiting } from "../testClock.js";

// External I/O is replaced at the HTTP boundary: no test can reach the live API.
type Request = { path: string; fields: Record<string, string> };
type Reply = { status?: number; body?: unknown; text?: () => Promise<string> };
type Answer = (request: Request, index: number) => Reply | Promise<Reply>;
const requests: Request[] = [];
const hosts = new Set<string>();
let answers: Record<string, Answer>;
mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { body?: unknown }) => {
    const { hostname, pathname: path } = new URL(String(url));
    hosts.add(hostname);
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) if (key !== "request_source") fields[key] = String(value);
    }
    const request = { path, fields };
    const index = sent(path).length;
    requests.push(request);
    const name = Object.keys(answers).find((prefix) => path.startsWith(prefix));
    if (!name) throw new Error(`unexpected request to ${path}`);
    const { status = 200, body, text } = await answers[name](request, index);
    return { ok: status < 300, status, text: text ?? (async () => JSON.stringify(body)) };
  },
}));
const { commands, run } = await import("../commands.js");
const { testIo } = await import("../testIo.js");

const CREATE = "/v2/campaigns/create";
const RUN = "/v2/campaigns/run";
const RESUME = "/v2/campaigns/resume";
const PAUSE = "/v2/campaigns/pause";
const PAID = [CREATE, RUN, RESUME];
const LIST = "/v1/campaigns/";
const ACCOUNT = "/v2/account";
const REPORTS = "/v1/reports/";

const KEY = "1a2b3c4d5e6f7a8";
const PLACE = "ChIJexample123abc456";
const PLACE2 = "ChIJexample789def012";
const BEFORE = "1767000000";
const AFTER = "1768050000";
const NOW = Date.UTC(2026, 0, 10, 12);
const TERMINAL = { stdinTty: true, stdoutTty: true, stderrTty: true };

const ok = (data: unknown, more: object = {}): Reply => ({ body: { code: 200, success: true, message: false, data, ...more } });
const refused = (status: number, message: string, data?: object): Reply => ({ status, body: { code: status, success: false, message, data } });
const said = (message: string): Reply => ({ body: { code: 200, success: false, message } });
const accepted = (): Reply => ({ body: { code: 200, success: true, message: "6 scans queued successfully." } });
const dropped = (): never => { throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }); };
const stalled = (): Reply => ({ text: () => new Promise(() => {}) });
const interrupted = () => {
  setTimeout(() => process.emit("SIGINT"), 0);
  return new Promise<never>(() => {});
};
const balance = (credits: number) => ok({ credits: { total_usable_credits: credits } });
const campaign = (over: object = {}) => ({
  report_key: KEY, name: "Weekly", status: "scheduled", frequency: "every week",
  last_run: BEFORE, last_run_date: "12/29/2025 4:20 AM", next_run: "1768600000", next_run_date: "1/16/2026 4:46 PM", credits_per_run: 300, ...over,
});
const listed = (over: object = {}) => ok({ reports: [campaign(over)], next_token: false });
/** A run reads the list before asking and again before sending. */
const BEFORE_SENDING = 2;
/** What the list shows on each reading after a run is sent; the last one is repeated. */
const readings = (...statuses: string[]): Answer => (_r, n) =>
  n < BEFORE_SENDING ? listed() : listed({ status: statuses[Math.min(n - BEFORE_SENDING, statuses.length - 1)], last_run: AFTER });
const scanOf = (report_key: string, timestamp = AFTER) => ({ report_key, timestamp, keyword: "pizza", campaign_key: KEY, location: { name: "Cafe", address: "1 Main St" }, places: {} });
/** The part of a scan that is printed. */
const printed = (report_key: string) => ({ report_key, keyword: "pizza", location: { name: "Cafe" } });
/** Time limits come due after a moment. */
const soon = {
  after: (_ms: number, fn: () => void) => {
    const timer = noWaiting.timer(fn, 20);
    return () => clearTimeout(timer);
  },
};

const sent = (path: string) => requests.filter((r) => r.path.startsWith(path));
const paid = () => requests.filter((r) => PAID.some((path) => r.path.startsWith(path)));

let folder: string;
beforeAll(() => {
  noWaiting.begin();
  folder = mkdtempSync(join(tmpdir(), "campaigns-"));
});
afterAll(() => {
  noWaiting.end();
  rmSync(folder, { recursive: true, force: true });
});
beforeEach(() => {
  requests.length = 0;
  answers = {
    [CREATE]: () => ok({ campaign_key: KEY, campaign_details: {} }),
    [RUN]: accepted,
    [RESUME]: () => ({ body: { code: 200, success: true, message: "Campaign resumed successfully." } }),
    [PAUSE]: () => ({ body: { code: 200, success: true, message: "Campaign paused successfully." } }),
    [LIST]: () => listed(),
    [ACCOUNT]: () => balance(5000),
    [REPORTS]: () => ok({ reports: [scanOf("r1"), scanOf("r2"), scanOf("old", BEFORE)], next_token: false }),
  };
});
afterEach(() => {
  expect([...hosts].filter((host) => host !== "api.localfalcon.com")).toEqual([]);
  // Recharging follows the account's own setting.
  for (const r of requests) expect(r.fields).not.toHaveProperty("block_recharge");
});

/** A clock that starts at NOW and moves only when something sleeps. */
function clock() {
  let now = NOW;
  return { now: () => now, sleep: async (ms: number) => { now += ms; } };
}
async function call(argv: string[], over: Parameters<typeof testIo>[0] = {}) {
  const { io, written } = testIo({ env: { LOCAL_FALCON_API_KEY: "test-only-key" }, ...clock(), ...over });
  const code = await run(["campaigns", ...argv], io);
  expect(written.stdout + written.stderr).not.toMatch(/_mcp|LocalFalcon[A-Z]/);
  return { code, ...written };
}
const json = (r: { stdout: string }) => JSON.parse(r.stdout);

const base: Record<string, string> = {
  name: "Weekly", "place-id": `${PLACE},${PLACE2}`, keyword: "pizza,pasta,pizza near me", grid: "9", radius: "2",
  frequency: "weekly", "start-date": "2026-02-10", "start-time": "9:00 AM", platforms: "google,gaio",
};
const create = (over: Record<string, string | undefined> = {}, ...more: string[]) => [
  "create",
  ...Object.entries({ ...base, ...over }).flatMap(([name, value]) => (value === undefined ? [] : [`--${name}=${value}`])),
  ...more,
];

describe("campaigns create", () => {
  test("sends one request with everything asked for, and prints the key", async () => {
    const r = await call(create({ unit: "km", "keyword-type": "both" }, "--ai-analysis", "--yes"));
    expect(r.code).toBe(0);
    expect(paid()).toHaveLength(1);
    expect(sent(CREATE)[0].fields).toEqual({
      name: "Weekly", platform: "google,gaio", measurement: "km", grid_size: "9", radius: "2", frequency: "weekly",
      place_id: `${PLACE},${PLACE2}`, keyword: "pizza,pasta,pizza near me", start_date: "02/10/2026", start_time: "9:00 AM",
      keyword_type: "both", ai_analysis: "1",
    });
    expect(json(r)).toEqual({
      campaign_key: KEY, name: "Weekly", frequency: "weekly", start_date: "2026-02-10", start_time: "9:00 AM",
      scans_per_run: 12, credits_per_run: 1272, approximate: true,
    });
  });

  test("shows the cost of one run, how often it repeats, what the limit covers and when it starts", async () => {
    const r = await call(create({}, "--max-credits", "972"));
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("Each run of this campaign will use 972 credits.");
    expect(r.stderr).toContain("12 scans");
    expect(r.stderr).toContain("repeats every week");
    expect(r.stderr).toMatch(/--max-credits covers one run, checked now, not later runs/);
    expect(r.stderr).toMatch(/first run is due on 2026-02-10 at 9:00 AM, in your account's time zone/);
    expect(paid()).toHaveLength(1);
  });

  test.each([
    ["one-time", "runs once"], ["daily", "every day"], ["biweekly", "every 2 weeks"], ["every-2-weeks", "every 2 weeks"],
    ["every-3-weeks", "every 3 weeks"], ["every-4-weeks", "every 4 weeks"], ["monthly", "every month"],
  ])("a %s campaign says so", async (frequency, text) => {
    expect((await call(create({ frequency }, "--yes"))).stderr).toContain(text);
    expect(paid()).toHaveLength(1);
  });

  // The clock is at noon UTC on 10 January.
  test.each([
    ["2026-01-09", "9:59 PM", "has passed"], ["2026-01-09", "10:00 PM", "may run right away"], ["2026-01-10", "12:00 PM", "may run right away"],
    ["2026-01-11", "2:00 AM", "may run right away"], ["2026-01-11", "2:01 AM", "is due on"],
  ])("a start of %s %s %s", async (date, time, text) => {
    let shown = "";
    const r = await call(create({ "start-date": date, "start-time": time }), {
      ...TERMINAL, err: (s) => { shown += s; }, ask: async () => { expect(shown).toContain(text); return "n"; },
    });
    expect(r.code).toBe(4);
    expect(paid()).toHaveLength(0);
  });

  test("the key is on stderr before anything is written to stdout", async () => {
    let shown = "";
    const marks: string[] = [];
    await call(create({}, "--yes"), {
      err: (s) => { shown += s; },
      wentThrough: (what) => { marks.push(what); },
      out: () => { expect(shown).toContain(`Campaign key: ${KEY}`); expect(marks).toHaveLength(1); },
    });
    expect(paid()).toHaveLength(1);
  });

  test.each<[string, Record<string, string | undefined>]>([
    ["no name", { name: undefined }], ["an empty name", { name: " " }], ["no place", { "place-id": undefined }], ["only commas", { "place-id": " , " }],
    ["a place with a space", { "place-id": "a b" }], ["no keyword", { keyword: undefined }], ["an empty keyword", { keyword: "," }],
    ["no grid", { grid: undefined }], ["an even grid", { grid: "8" }], ["a grid too large", { grid: "23" }], ["no radius", { radius: undefined }],
    ["a radius too large", { radius: "101" }], ["a unit", { unit: "m" }], ["no frequency", { frequency: undefined }], ["a frequency", { frequency: "yearly" }],
    ["no date", { "start-date": undefined }], ["a date that does not exist", { "start-date": "2026-02-30" }], ["a US date", { "start-date": "02/10/2026" }],
    ["no time", { "start-time": undefined }], ["a 24-hour time", { "start-time": "21:00" }], ["a time", { "start-time": "13:00 PM" }],
    ["a platform", { platforms: "google,bing" }], ["empty platforms", { platforms: "," }], ["a keyword type", { "keyword-type": "maps" }],
    ["AI keywords on maps", { platforms: "google", "keyword-type": "ai" }], ["AI keywords with no platform given", { platforms: undefined, "keyword-type": "ai" }],
    ["map keywords on AI", { platforms: "gaio,chatgpt", "keyword-type": "traditional" }], ["a limit", { "max-credits": "lots" }],
  ])("bad usage: %s", async (_name, over) => {
    expect((await call(create(over, "--yes"))).code).toBe(2);
    expect(requests).toHaveLength(0);
  });

  test("repeated places and keywords are sent and counted once", async () => {
    const r = await call(create({ "place-id": `${PLACE}, ${PLACE}`, keyword: "Pizza, pizza,, pasta", platforms: undefined }, "--yes"));
    expect(json(r).credits_per_run).toBe(162);
    expect(sent(CREATE)[0].fields).toMatchObject({ place_id: PLACE, keyword: "Pizza,pasta" });
    expect(paid()).toHaveLength(1);
  });

  test("a map that may be a location's own is counted, and marked", async () => {
    const r = await call(create({ platforms: "native,google", "place-id": PLACE, keyword: "pizza" }, "--yes"));
    expect(json(r)).toMatchObject({ credits_per_run: 162, approximate: true });
    expect(r.stderr).toContain("about 162 credits");
    expect(r.stderr).toMatch(/own map/);
    expect(paid()).toHaveLength(1);
  });

  test.each([[[], 4], [["--max-credits", "971"], 4], [["--max-credits", "971", "--yes"], 4]])("%p sends nothing", async (more, code) => {
    expect(await call(create({}, ...more))).toMatchObject({ code, stdout: "" });
    expect(paid()).toHaveLength(0);
  });

  test("a balance below the cost is a warning, and it is still sent", async () => {
    answers[ACCOUNT] = () => balance(971);
    const r = await call(create({}, "--yes"));
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/Warning.*recharge.*pause/);
    expect(paid()).toHaveLength(1);
  });

  test("without a key it exits 3", async () => {
    expect((await call(create({}, "--yes"), { env: {} })).code).toBe(3);
    expect(requests).toHaveLength(0);
  });

  test("Ctrl-C before it is sent exits 4", async () => {
    const r = await call(create({}, "--yes"), { err: (s) => { if (s.includes("972")) process.emit("SIGINT"); } });
    expect(r.code).toBe(4);
    expect(paid()).toHaveLength(0);
  });

  test("what was left out is listed, and exits 6", async () => {
    const exceptions = {
      locations: [{ place_id: PLACE2, message: "No access." }],
      location_settings: [{ place_id: PLACE, setting: "grid", message: "Not saved." }],
      keywords: [{ keyword: "pasta", message: "Exists." }],
    };
    answers[CREATE] = () => ok({ campaign_key: KEY }, { exceptions });
    const r = await call(create({}, "--yes"));
    expect(r.code).toBe(6);
    expect(json(r)).toMatchObject({ campaign_key: KEY, exceptions });
    expect(r.stderr).toMatch(new RegExp(`${PLACE2}.*No access\\.[^]*grid.*${PLACE}.*Not saved\\.[^]*pasta.*Exists\\.`));
    expect(r.stderr).toContain("Do not create it again");
    expect(paid()).toHaveLength(1);
  });

  test("what is refused because it is there already is not called left out", async () => {
    answers[CREATE] = () => ok({ campaign_key: KEY }, { exceptions: {
      locations: [{ place_id: PLACE2, message: "This location already exists within this campaign." }],
      keywords: [{ keyword: "pasta", message: "This keyword already exists within this campaign." }],
    } });
    const r = await call(create({}, "--yes"));
    expect(r.code).toBe(6);
    expect(r.stderr).not.toContain("left out");
    expect(r.stderr.match(/may already be included/g)).toHaveLength(2);
    expect(json(r)).toMatchObject({ credits_per_run: 972 });
    expect(paid()).toHaveLength(1);
  });

  test("a refusal that leaves a draft exits 6 with its key", async () => {
    answers[CREATE] = () => refused(400, "You do not have enough credits to start this campaign.", { campaign_key: KEY });
    const r = await call(create({}, "--yes"));
    expect(r.code).toBe(6);
    expect(json(r)).toEqual({ campaign_key: KEY, status: "draft" });
    expect(r.stderr).toMatch(/enough credits[^]*unstarted draft[^]*Nothing ran and no credits were used[^]*web app/);
    expect(paid()).toHaveLength(1);
  });

  test("a refusal to start a campaign that is not finished leaves a draft too", async () => {
    answers[CREATE] = () => refused(400, "You must finish configuring this campaign before it can be started.", { campaign_key: KEY });
    const r = await call(create({}, "--yes"));
    expect(r.code).toBe(6);
    expect(json(r)).toEqual({ campaign_key: KEY, status: "draft" });
    expect(paid()).toHaveLength(1);
  });

  test.each([
    "Your campaign is currently running. You cannot modify this campaign until the current run is finished.",
    "This campaign is not a draft and cannot be triggered to start.",
    "This campaign is already active and scheduled.",
    "Something unfamiliar.",
  ])("any other refusal that names a campaign is an unknown outcome: %s", async (message) => {
    answers[CREATE] = () => refused(400, message, { campaign_key: KEY });
    const r = await call(create({}, "--yes"));
    expect(r).toMatchObject({ code: 5, stdout: "" });
    expect(r.stderr).toContain(KEY);
    expect(r.stderr).toContain("localfalcon campaigns list");
    expect(r.stderr).toContain(message);
    expect(r.stderr).not.toContain("Nothing ran");
    expect(paid()).toHaveLength(1);
  });

  test("a refusal before anything was made is a plain failure", async () => {
    answers[CREATE] = () => refused(400, "These Place IDs are not in your saved locations.");
    const r = await call(create({}, "--yes"));
    expect(r).toMatchObject({ code: 1, stdout: "" });
    expect(r.stderr).not.toContain("draft");
    expect(paid()).toHaveLength(1);
  });

  test.each<[string, Answer, boolean]>([
    ["a server error with a key", () => refused(500, "No answer.", { campaign_key: KEY }), true],
    ["a server error", () => refused(500, "No answer."), false],
    ["a dropped connection", dropped, false],
    ["a timeout", () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); }, false],
    ["a success without a key", () => ok({}), false],
    ["Ctrl-C", interrupted, false],
    ["a reply that stops after its headers", stalled, false],
  ])("%s is an unknown outcome, sent once", async (name, answer, hasKey) => {
    answers[CREATE] = answer;
    const waits = name === "Ctrl-C" || name.includes("headers");
    const r = await call(create({}, "--yes"), waits ? soon : {});
    expect(r).toMatchObject({ code: 5, stdout: "" });
    expect(r.stderr).toContain("localfalcon campaigns list");
    expect(r.stderr).toMatch(/by its name.*draft.*does not appear/);
    expect(r.stderr.includes(KEY)).toBe(hasKey);
    expect(paid()).toHaveLength(1);
  });
});

describe("campaigns create --file", () => {
  const contents = {
    name: "From a file", placeId: `${PLACE},${PLACE2}`, keyword: "pizza", gridSize: 9, radius: 2.5, measurement: "mi",
    frequency: "monthly", startDate: "2026-02-10", startTime: "9:00 am",
  };
  let count = 0;
  const file = (data: unknown) => {
    const path = join(folder, `${count++}.json`);
    writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data));
    return ["create", "--file", path];
  };

  test("sends what the file says, with location settings and email", async () => {
    const locationSettings = { [PLACE2]: { grid_size: "5", platforms: "google,apple" } };
    const r = await call([...file(`\ufeff${JSON.stringify({
      ...contents, locationSettings, notify: true, emailRecipients: "a@example.com, b@example.com", emailSubject: "Done", emailBody: "Hello",
    })}`), "--yes"]);
    expect(r.code).toBe(0);
    expect(sent(CREATE)[0].fields).toEqual({
      name: "From a file", place_id: `${PLACE},${PLACE2}`, keyword: "pizza", grid_size: "9", radius: "2.5", measurement: "mi", frequency: "monthly",
      start_date: "02/10/2026", start_time: "9:00 AM", location_settings: JSON.stringify(locationSettings),
      notify: "1", email_recipients: "a@example.com,b@example.com", email_subject: "Done", email_body: "Hello",
    });
    expect(json(r).credits_per_run).toBe(81 + 2 * 25);
    expect(r.stderr).toContain("a@example.com, b@example.com");
    expect(paid()).toHaveLength(1);
  });

  // Each location has one keyword on the campaign's 9x9 grid, on its own map, unless its settings say otherwise.
  test.each<[string, object, string[], number, number, boolean]>([
    ["a smaller grid", { [PLACE]: { grid_size: "3" } }, ["grid"], 90, 162, true],
    ["a larger grid", { [PLACE]: { grid_size: "11" } }, ["grid"], 202, 202, false],
    ["other platforms", { [PLACE]: { platforms: "gaio,gemini" } }, ["platforms"], 243, 243, false],
    ["a smaller grid with more platforms", { [PLACE]: { grid_size: "3", platforms: "gaio,gemini" } }, ["grid"], 99, 243, true],
  ])("%s that was not applied gives the higher cost", async (_name, locationSettings, settings, shown, higher, above) => {
    answers[CREATE] = () => ok({ campaign_key: KEY }, {
      exceptions: { location_settings: settings.map((setting) => ({ place_id: PLACE, setting, message: "Not saved." })) },
    });
    const r = await call([...file({ ...contents, locationSettings }), "--max-credits", String(shown)]);
    expect(r.code).toBe(6);
    expect(r.stderr).toContain(`use ${shown} credits`);
    expect(json(r)).toMatchObject({ credits_per_run: higher, approximate: true });
    expect(r.stderr.includes(`localfalcon campaigns pause ${KEY}`)).toBe(above);
    expect(r.stderr.includes(`above --max-credits ${shown}`)).toBe(above);
    expect(paid()).toHaveLength(1);
  });

  test.each([
    ["This location already exists within this campaign.", "may already be included"],
    ["The campaign service did not respond. Please try again.", "may not have been added"],
    ["No access.", "was left out"],
  ])("a location refused with %p may be there without its own settings", async (message, wording) => {
    answers[CREATE] = () => ok({ campaign_key: KEY }, { exceptions: { locations: [{ place_id: PLACE2, message }] } });
    const locationSettings = { [PLACE2]: { grid_size: "3", radius: "1" } };
    const r = await call([...file({ ...contents, gridSize: 21, locationSettings }), "--max-credits", "500"]);
    expect(r.code).toBe(6);
    expect(r.stderr).toContain("use 450 credits");
    expect(json(r)).toMatchObject({ credits_per_run: 882, approximate: true });
    expect(r.stderr).toMatch(new RegExp(`${PLACE2} ${wording}.*own settings may not have been applied`));
    expect(r.stderr).toContain("above --max-credits 500");
    expect(r.stderr).toContain(`localfalcon campaigns pause ${KEY}`);
    expect(paid()).toHaveLength(1);
  });

  test("a location or keyword that got no answer may not have been added, and has no settings to lose", async () => {
    const message = "The campaign service did not respond. Please try again.";
    answers[CREATE] = () => ok({ campaign_key: KEY }, { exceptions: { locations: [{ place_id: PLACE, message }], keywords: [{ keyword: "pizza", message }] } });
    const r = await call([...file(contents), "--yes"]);
    expect(r.code).toBe(6);
    expect(r.stderr.match(/may not have been added/g)).toHaveLength(2);
    expect(r.stderr).not.toMatch(/left out|own settings|campaigns pause/);
    expect(json(r).credits_per_run).toBe(162);
    expect(paid()).toHaveLength(1);
  });

  test("a cost that went up and one that went down do not cancel out", async () => {
    const locationSettings = { [PLACE]: { grid_size: "3" }, [PLACE2]: { grid_size: "11" } };
    answers[CREATE] = () => ok({ campaign_key: KEY }, {
      exceptions: { location_settings: [PLACE, PLACE2].map((place_id) => ({ place_id, setting: "grid", message: "No answer." })) },
    });
    const r = await call([...file({ ...contents, locationSettings }), "--yes"]);
    expect(json(r).credits_per_run).toBe(81 + 121);
    expect(r.stderr).toContain(`localfalcon campaigns pause ${KEY}`);
    expect(paid()).toHaveLength(1);
  });

  test("the people who will be emailed are named before the question", async () => {
    let shown = "";
    await call(file({ ...contents, notify: true, emailRecipients: "a@example.com", emailSubject: "Done" }), {
      ...TERMINAL, err: (s) => { shown += s; }, ask: async () => { expect(shown).toContain("a@example.com"); return "n"; },
    });
    expect(shown).toContain("a@example.com");
    expect(paid()).toHaveLength(0);
  });

  test.each<[string, unknown]>([
    ["an unknown name", { ...contents, blockRecharge: true }], ["block_recharge", { ...contents, block_recharge: false }],
    ["a missing name", { ...contents, name: undefined }], ["a list for keywords", { ...contents, keyword: ["pizza"] }],
    ["an even grid", { ...contents, gridSize: 8 }], ["text for a switch", { ...contents, aiAnalysis: "yes" }],
    ["a US date", { ...contents, startDate: "02/10/2026" }], ["null", { ...contents, platforms: null }],
    ["not an object", [contents]], ["not JSON", "{name:"],
    ["settings for another place", { ...contents, locationSettings: { other: { grid_size: "5" } } }],
    ["an unknown setting", { ...contents, locationSettings: { [PLACE]: { gridSize: "5" } } }],
    ["empty settings", { ...contents, locationSettings: { [PLACE]: {} } }],
    ["a bad location grid", { ...contents, locationSettings: { [PLACE]: { grid_size: "4" } } }],
    ["a bad location unit", { ...contents, locationSettings: { [PLACE]: { measurement: "m" } } }],
    ["a bad location radius", { ...contents, locationSettings: { [PLACE]: { radius: "0" } } }],
    ["a bad location platform", { ...contents, locationSettings: { [PLACE]: { platforms: "bing" } } }],
    ["a location that would have no scans", { ...contents, keywordType: "traditional", locationSettings: { [PLACE]: { platforms: "gaio" } } }],
    ["email without recipients", { ...contents, notify: true, emailSubject: "Done" }],
    ["email without a subject", { ...contents, notify: true, emailRecipients: "a@example.com" }],
    ["a bad address", { ...contents, notify: true, emailRecipients: "someone", emailSubject: "Done" }],
    ["recipients without notify", { ...contents, emailRecipients: "a@example.com" }],
  ])("bad usage: %s", async (_name, data) => {
    expect((await call([...file(data), "--yes"])).code).toBe(2);
    expect(requests).toHaveLength(0);
  });

  test("cannot be combined with campaign options, and must exist", async () => {
    for (const option of [["--name", "x"], ["--unit", "km"], ["--ai-analysis"], ["--frequency", "daily"]]) {
      expect((await call([...file(contents), ...option, "--yes"])).code).toBe(2);
    }
    expect((await call(["create", "--file", join(folder, "none.json"), "--yes"])).code).toBe(2);
    expect(requests).toHaveLength(0);
  });
});

describe("campaigns run", () => {
  test("sends one run", async () => {
    const r = await call(["run", KEY, "--yes"]);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual({ campaign_key: KEY, name: "Weekly", status: "running", credits: 300, approximate: true });
    expect(r.stderr).toContain("This run will use about 300 credits.");
    expect(r.stderr).toContain(`Campaign key: ${KEY}. Do not run it again.`);
    expect(r.stderr).toContain(`localfalcon campaigns wait ${KEY}`);
    expect(paid().map((q) => q.fields)).toEqual([{ campaign_key: KEY }]);
  });

  test.each([undefined, "", null, 0, "many"])("nothing is sent when the cost is %p, whatever was approved", async (credits_per_run) => {
    for (const command of ["run", "resume"]) {
      for (const approval of [["--yes"], ["--max-credits", "99999"]]) {
        answers[LIST] = () => listed({ credits_per_run, status: command === "resume" ? "paused" : "scheduled" });
        const r = await call([command, KEY, ...approval]);
        expect(r).toMatchObject({ code: 1, stdout: "" });
        expect(r.stderr).toContain("did not say what a run of this campaign costs. Nothing was sent.");
      }
    }
    expect(paid()).toHaveLength(0);
  });

  test.each([[300, "300", 0], ["300", "300", 0], [300, "299", 4]])(
    "credits_per_run %p with a limit of %s exits %d",
    async (credits_per_run, limit, code) => {
      answers[LIST] = () => listed({ credits_per_run });
      expect((await call(["run", KEY, "--max-credits", limit])).code).toBe(code);
      expect(paid()).toHaveLength(code ? 0 : 1);
    },
  );

  test("a cost from the list is approximate wherever it is shown", async () => {
    answers[LIST] = () => listed({ credits_per_run: 300 });
    const r = await call(["run", KEY, "--yes"]);
    expect(r.stderr).toContain("about 300 credits");
    expect(json(r)).toMatchObject({ credits: 300, approximate: true });
    expect(paid()).toHaveLength(1);
  });

  test.each<[string, Reply, number, string]>([
    ["is running", listed({ status: "running", last_run: AFTER }), 4, `localfalcon campaigns wait ${KEY}`],
    ["has run since", listed({ last_run: AFTER }), 4, `localfalcon campaigns wait ${KEY}`],
    ["costs more", listed({ credits_per_run: 301 }), 4, "cost"],
    ["no longer has a cost", listed({ credits_per_run: undefined }), 1, "cost"],
    ["is gone", ok({ reports: [] }), 1, "Nothing was sent"],
    ["cannot be read", refused(500, "Broken."), 1, "Nothing was sent"],
  ])("a campaign that %s by the time it is approved is not run", async (_name, second, code, message) => {
    answers[LIST] = (_r, n) => (n ? second : listed({ credits_per_run: 300 }));
    const r = await call(["run", KEY], { ...TERMINAL, ask: async () => { expect(sent(LIST)).toHaveLength(1); return "y"; } });
    expect(r).toMatchObject({ code, stdout: "" });
    expect(r.stderr).toContain(message);
    expect(r.stderr).toContain("Nothing was sent");
    expect(paid()).toHaveLength(0);
  });

  test("Ctrl-C while the campaign is read again sends nothing", async () => {
    answers[LIST] = (_r, n) => (n ? interrupted() : listed());
    expect(await call(["run", KEY, "--yes"])).toMatchObject({ code: 4, stdout: "" });
    expect(paid()).toHaveLength(0);
  });

  test("a list that is never answered sends nothing", async () => {
    answers[LIST] = stalled;
    for (const command of ["run", "resume"]) {
      const r = await call([command, KEY, "--yes"], soon);
      expect(r).toMatchObject({ code: 1, stdout: "" });
      expect(r.stderr).toMatch(/timed out[^]*Nothing was sent/);
    }
    expect(paid()).toHaveLength(0);
  });

  test("a balance below the cost is a warning, and it is still sent", async () => {
    answers[LIST] = () => listed({ credits_per_run: 300 });
    answers[ACCOUNT] = () => balance(10);
    const r = await call(["run", KEY, "--yes"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/Warning.*recharge.*pause/);
    expect(paid()).toHaveLength(1);
  });

  test.each<[string, Answer, number, string]>([
    ["already running", () => listed({ status: "running" }), 4, `localfalcon campaigns wait ${KEY}`],
    ["not in the list", () => ok({ reports: [campaign({ report_key: "other" })] }), 1, "Nothing was sent"],
    ["a list that repeats itself", () => ok({ reports: [], next_token: "same" }), 1, "Nothing was sent"],
    ["a list that fails", () => refused(500, "Broken."), 1, "Broken."],
    ["a refused key", () => refused(401, "Invalid API key."), 3, "Invalid"],
  ])("%s sends nothing", async (_name, answer, code, text) => {
    answers[LIST] = answer;
    for (const wait of [[], ["--wait"]]) {
      const r = await call(["run", KEY, "--yes", ...wait]);
      expect(r).toMatchObject({ code, stdout: "" });
      expect(r.stderr).toContain(text);
    }
    expect(paid()).toHaveLength(0);
  });

  test.each([[[]], [["a/b"]], [[KEY, KEY]], [[KEY, "--timeout", "5"]], [[KEY, "--max-credits", "x"]]])("%p is bad usage", async (more) => {
    expect((await call(["run", ...more, "--yes"])).code).toBe(2);
    expect(requests).toHaveLength(0);
  });

  test("without approval nothing is sent, and the reply says what to add", async () => {
    const r = await call(["run", KEY]);
    expect(r).toMatchObject({ code: 4, stdout: "" });
    expect(r.stderr).toContain("add --max-credits 300, or a higher number");
    expect(r.stderr).not.toMatch(/ask the user|asking them/i);
    expect(paid()).toHaveLength(0);
  });

  test.each<[string, Answer, number]>([
    ["a refusal", () => said("Specified campaign is paused."), 1],
    ["too few credits", () => said("User does not have enough credits to run campaign (Has 1, needs 2)"), 4],
    ["a server error", () => refused(500, "Broken."), 5],
    ["no reason", () => ({ body: { code: 200, success: false, message: false } }), 5],
    ["a dropped connection", dropped, 5],
    ["a timeout", () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); }, 5],
  ])("%s", async (_name, answer, code) => {
    answers[RUN] = answer;
    const r = await call(["run", KEY, "--yes", "--wait"]);
    expect(r).toMatchObject({ code, stdout: "" });
    if (code === 5) expect(r.stderr).toMatch(/Do not run it again.*localfalcon campaigns list --all.*running.*last_run/);
    if (code === 4) expect(r.stderr).toContain(`localfalcon campaigns resume ${KEY}`);
    expect(paid()).toHaveLength(1);
  });

  test("a reply that stops after its headers ends with an unknown outcome", async () => {
    let answer = (_text: string) => {};
    answers[RUN] = () => ({ text: () => new Promise((resolve) => { answer = resolve; }) });
    const limits: number[] = [];
    const quiet = console.error;
    const { io, written } = testIo({
      env: { LOCAL_FALCON_API_KEY: "test-only-key" }, ...clock(),
      after: (ms, fn) => { limits.push(ms); return soon.after(ms, fn); },
    });
    expect(await run(["campaigns", "run", KEY, "--yes"], io)).toBe(5);
    expect(limits).toContain(120_000);
    const before = { ...written };
    answer("<html>");
    await new Promise((resolve) => noWaiting.timer(resolve, 10));
    expect(written).toEqual(before);
    expect(console.error).toBe(quiet);
    expect(paid()).toHaveLength(1);
  });

  test("a reply just after Ctrl-C keeps the key and exits 7", async () => {
    answers[RUN] = () => {
      process.emit("SIGINT");
      return new Promise((resolve) => noWaiting.timer(() => resolve(accepted()), 2));
    };
    const r = await call(["run", KEY, "--yes", "--wait"], soon);
    expect(r.code).toBe(7);
    expect(json(r)).toEqual({ campaign_key: KEY, status: "running" });
    expect(r.stderr).toContain(`localfalcon campaigns wait ${KEY}`);
    expect(paid()).toHaveLength(1);
  });
});

test("a refusal just after Ctrl-C gives its reason, and says how to resume", async () => {
  answers[RUN] = () => {
    process.emit("SIGINT");
    return new Promise((resolve) => noWaiting.timer(() => resolve(said("User does not have enough credits to run campaign (Has 1, needs 2)")), 2));
  };
  const r = await call(["run", KEY, "--yes", "--wait"], soon);
  expect(r).toMatchObject({ code: 4, stdout: "" });
  expect(r.stderr).toContain("enough credits");
  expect(r.stderr).toContain(`localfalcon campaigns resume ${KEY}`);
  expect(r.stderr).not.toContain("may have gone through");
  expect(paid()).toHaveLength(1);
});

describe("campaigns run --wait", () => {
  const wait = ["run", KEY, "--yes", "--wait"];

  test.each([
    [["running", "running", "scheduled", "scheduled"], 4],
    [["running", "scheduled", "running", "scheduled", "scheduled"], 5],
    [["running", "complete", "complete"], 3],
    [["scheduled", "scheduled"], 2],
  ])("readings %p", async (statuses, checks) => {
    answers[LIST] = readings(...statuses);
    const r = await call(wait);
    expect(r.code).toBe(0);
    expect(sent(LIST)).toHaveLength(BEFORE_SENDING + checks);
    expect(json(r)).toMatchObject({ campaign_key: KEY, status: statuses.at(-1), last_run: AFTER, reports: [printed("r1"), printed("r2")] });
    expect(sent(REPORTS)[0].fields).toEqual({ limit: "100", campaign_key: KEY, start_date: "01/09/2026" });
    expect(paid()).toHaveLength(1);
  });

  test("readings from before the run do not end it", async () => {
    answers[LIST] = (_r, n) => listed({ last_run: n < 5 ? BEFORE : AFTER });
    expect((await call(wait)).code).toBe(0);
    expect(sent(LIST)).toHaveLength(7);
    expect(paid()).toHaveLength(1);
  });

  test("failed readings do not end it", async () => {
    answers[LIST] = (_r, n) => (n < BEFORE_SENDING ? listed() : n === 3 ? dropped() : listed({ status: n < 5 ? "running" : "scheduled", last_run: AFTER }));
    expect((await call(wait)).code).toBe(0);
    expect(paid()).toHaveLength(1);
  });

  test("a campaign on page 3 is read from that page afterwards", async () => {
    let reads = 0;
    answers[LIST] = ({ fields: { next_token } }) => {
      if (!next_token) return ok({ reports: [], next_token: "p2" });
      if (next_token === "p2") return ok({ reports: [], next_token: "p3" });
      return readings("running", "scheduled")({ path: LIST, fields: {} }, reads++);
    };
    expect((await call(wait)).code).toBe(0);
    expect(sent(LIST).map((r) => r.fields.next_token)).toEqual([undefined, "p2", "p3", "p3", "p3", "p3", "p3"]);
    expect(paid()).toHaveLength(1);
  });

  test("at the limit it exits 7 and says how to wait", async () => {
    answers[LIST] = readings("running");
    const time = clock();
    const naps: number[] = [];
    const r = await call([...wait], { now: time.now, sleep: async (ms) => { naps.push(ms); await time.sleep(ms); } });
    expect(r.code).toBe(7);
    expect(json(r)).toEqual({ campaign_key: KEY, status: "running" });
    expect(r.stderr).toMatch(new RegExp(`still running[^]*localfalcon campaigns wait ${KEY}`));
    expect(time.now() - NOW).toBe(3_600_000);
    expect(naps[0]).toBe(15_000);
    expect(Math.max(...naps)).toBe(60_000);
    expect(paid()).toHaveLength(1);
  });

  test("Ctrl-C while waiting exits 7", async () => {
    answers[LIST] = readings("running");
    const r = await call(wait, { sleep: interrupted });
    expect(r.code).toBe(7);
    expect(json(r)).toEqual({ campaign_key: KEY, status: "running" });
    expect(paid()).toHaveLength(1);
  });

  test("a refused key while waiting exits 3 and does not lose the run", async () => {
    answers[LIST] = (_r, n) => (n < BEFORE_SENDING ? listed() : refused(401, "Invalid API key."));
    const r = await call(wait);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("Do not run it again");
    expect(json(r)).toEqual({ campaign_key: KEY, status: "running" });
    expect(paid()).toHaveLength(1);
  });

  test.each<[string, Answer]>([
    ["fail", () => refused(500, "Broken.")],
    ["are all from other runs", () => ok({ reports: [scanOf("old", BEFORE)] })],
    ["never arrive", stalled],
  ])("reports that %s exit 6", async (name, answer) => {
    answers[LIST] = readings("running", "scheduled");
    answers[REPORTS] = answer;
    const r = await call(wait, name.startsWith("never") ? soon : {});
    expect(r.code).toBe(6);
    expect(json(r)).toMatchObject({ campaign_key: KEY, status: "scheduled", reports: [] });
    expect(r.stderr).toContain(`localfalcon reports list --campaign ${KEY}`);
    expect(paid()).toHaveLength(1);
  });

  test("a page of reports that fails leaves the ones already read, and exits 6", async () => {
    answers[LIST] = readings("running", "scheduled");
    answers[REPORTS] = ({ fields }) => (fields.next_token ? refused(500, "Broken.") : ok({ reports: [scanOf("r1")], next_token: "p2" }));
    const r = await call(wait);
    expect(r.code).toBe(6);
    expect(json(r).reports).toEqual([printed("r1")]);
    expect(paid()).toHaveLength(1);
  });
});

describe("a run with fewer reports than scans", () => {
  const over = (scans: unknown): Answer => (_r, n) => (n < BEFORE_SENDING ? listed({ scans }) : listed({ status: n === BEFORE_SENDING ? "running" : "scheduled", last_run: AFTER, scans }));

  test.each([[["run", KEY, "--yes", "--wait"]], [["wait", KEY]]])("%p prints what there is and exits 6", async (argv) => {
    answers[LIST] = argv[0] === "run" ? over("6") : () => listed({ last_run: AFTER, scans: "6" });
    const r = await call(argv);
    expect(r.code).toBe(6);
    expect(json(r)).toMatchObject({ scans: 6, reports: [printed("r1"), printed("r2")] });
    expect(r.stderr).toMatch(/only 2 of its 6 scans have reports.*Do not run it again/);
    expect(r.stderr).toContain(`localfalcon campaigns wait ${KEY}`);
  });

  test.each(["2", 2, "1", undefined, false])("%p scans is no shortfall", async (scans) => {
    answers[LIST] = () => listed({ last_run: AFTER, scans });
    expect((await call(["wait", KEY])).code).toBe(0);
  });
});

describe("campaigns wait", () => {
  test("on a campaign that is not running it looks again, and then prints the reports of its last run", async () => {
    const time = clock();
    const r = await call(["wait", KEY], time);
    expect(time.now() - NOW).toBe(15_000);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual({
      campaign_key: KEY, name: "Weekly", status: "scheduled", last_run: BEFORE, last_run_date: "12/29/2025 4:20 AM", reports: [printed("old")],
    });
    expect(r.stderr).toContain("The campaign is not running. These are the reports of its last run, on 12/29/2025 4:20 AM.");
    answers[LIST] = () => listed({ last_run_date: undefined });
    expect((await call(["wait", KEY])).stderr).toContain("the reports of its last run.");
    expect(requests.slice(0, 3).map((q) => q.path)).toEqual([LIST, LIST, REPORTS]);
  });

  test.each([["has run before", BEFORE], ["has never run", false]])("one that %s and turns out to be running is waited for", async (_name, last_run) => {
    answers[LIST] = (_r, n) => (n === 0 ? listed({ last_run }) : listed({ status: n < 3 ? "running" : "scheduled", last_run: AFTER }));
    const r = await call(["wait", KEY]);
    expect(r.code).toBe(0);
    expect(json(r)).toMatchObject({ last_run: AFTER, reports: [printed("r1"), printed("r2")] });
    expect(r.stderr).not.toContain("not running");
    expect(sent(LIST)).toHaveLength(5);
  });

  test("a first look alone does not settle it: at the limit and at Ctrl-C it exits 7", async () => {
    answers[LIST] = (_r, n) => (n ? refused(500, "Broken.") : listed());
    expect(await call(["wait", KEY, "--timeout", "1m"])).toMatchObject({ code: 7, stderr: expect.stringContaining("may be still running") });
    answers[LIST] = () => listed();
    expect((await call(["wait", KEY], { sleep: interrupted })).code).toBe(7);
  });

  test("a limit shorter than the time between two looks is kept", async () => {
    const time = clock();
    expect((await call(["wait", KEY, "--timeout", "5s"], time)).code).toBe(0);
    expect(time.now() - NOW).toBe(5_000);
  });

  test("reports of that run that cannot be read exit 6", async () => {
    answers[REPORTS] = () => refused(500, "Broken.");
    const r = await call(["wait", KEY]);
    expect(r.code).toBe(6);
    expect(json(r)).toMatchObject({ campaign_key: KEY, reports: [] });
    expect(r.stderr).toContain(`localfalcon reports list --campaign ${KEY}`);
  });

  test("one that has never run gives only its state", async () => {
    answers[LIST] = () => listed({ last_run: false, last_run_date: false });
    const r = await call(["wait", KEY]);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual({ campaign_key: KEY, name: "Weekly", status: "scheduled", last_run: false, last_run_date: false });
    expect(r.stderr).toContain("has not run yet");
    expect(requests.map((q) => q.path)).toEqual([LIST, LIST]);
  });

  test("a list that is never answered does not outlast --timeout", async () => {
    answers[LIST] = stalled;
    const limits: number[] = [];
    const r = await call(["wait", KEY, "--timeout", "30s"], { after: (ms, fn) => { limits.push(ms); return ms > 30_000 ? () => {} : soon.after(ms, fn); } });
    expect(r).toMatchObject({ code: 1, stdout: "" });
    expect(r.stderr).toContain("timed out");
    expect(limits).toContain(30_000);
    expect(paid()).toHaveLength(0);
  });

  test("shows one line on a terminal, and clears it", async () => {
    answers[LIST] = (_r, n) => listed({ status: n < 3 ? "running" : "scheduled", last_run: AFTER });
    const r = await call(["wait", KEY], TERMINAL);
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(new RegExp(`\\r. Waiting for campaign ${KEY}… 0:00`));
    expect(r.stderr).toMatch(/\r +\rThe run is over/);
  });

  test("waits for a running one and prints its reports, sending nothing paid", async () => {
    answers[LIST] = (_r, n) => listed({ status: n < 3 ? "running" : "scheduled", last_run: AFTER });
    const r = await call(["wait", KEY]);
    expect(r.code).toBe(0);
    expect(json(r).reports).toHaveLength(2);
    expect(paid()).toHaveLength(0);
  });

  test("at the limit it exits 7, and an unknown key exits 1", async () => {
    answers[LIST] = () => listed({ status: "running" });
    expect((await call(["wait", KEY, "--timeout", "5m"])).code).toBe(7);
    expect((await call(["wait", "other"])).code).toBe(1);
    expect((await call(["wait"])).code).toBe(2);
    expect(paid()).toHaveLength(0);
  });
});

describe("campaigns pause", () => {
  test("needs no approval", async () => {
    const r = await call(["pause", KEY]);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual({ campaign_key: KEY, status: "paused" });
    expect(requests.map((q) => q.path)).toEqual([PAUSE]);
  });

  test("is tried again after too many requests", async () => {
    const accept = answers[PAUSE];
    answers[PAUSE] = (r, n) => (n < 2 ? refused(429, "Too many requests.") : accept(r, n));
    expect((await call(["pause", KEY])).code).toBe(0);
    expect(sent(PAUSE)).toHaveLength(3);
  });

  test("one that is paused already is done", async () => {
    answers[PAUSE] = () => said("This campaign is aleady paused.");
    const r = await call(["pause", KEY]);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual({ campaign_key: KEY, status: "paused" });
    expect(r.stderr).toContain("already paused");
  });

  test.each<[string, Answer]>([
    ["a server error", () => refused(500, "Broken.")],
    ["a dropped connection", dropped],
    ["a reply that stops after its headers", stalled],
  ])("%s leaves it unknown, and says that pausing again is safe", async (name, answer) => {
    answers[PAUSE] = answer;
    const r = await call(["pause", KEY], name.startsWith("a reply") ? soon : {});
    expect(r).toMatchObject({ code: 5, stdout: "" });
    expect(r.stderr).toMatch(/may or may not be paused.*localfalcon campaigns list --all.*Pausing it again is safe/);
  });

  test.each<[string, Answer]>([
    ["running", () => said("Your campaign is currently running.")],
    ["not one that can be paused", () => said("This campaign cannot be paused.")],
    ["part of a paused account", () => said("Your account is paused.")],
    ["not found", () => refused(404, "The campaign you requested is not available.")],
  ])("a campaign that is %s exits 1", async (_name, answer) => {
    answers[PAUSE] = answer;
    expect(await call(["pause", KEY])).toMatchObject({ code: 1, stdout: "" });
  });
});

describe("campaigns resume", () => {
  beforeEach(() => { answers[LIST] = (_r, n) => listed(n ? {} : { status: "paused", next_run: false, next_run_date: false }); });

  test("sends one request and shows the next run", async () => {
    const r = await call(["resume", KEY, "--yes"]);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual({ campaign_key: KEY, name: "Weekly", status: "scheduled", next_run: "1768600000", next_run_date: "1/16/2026 4:46 PM" });
    expect(r.stderr).toContain("Each run of this campaign will use about 300 credits.");
    expect(r.stderr).toMatch(/repeats every week/);
    expect(r.stderr).toMatch(/run may follow soon/);
    expect(r.stderr).toContain(`Campaign key: ${KEY}`);
    expect(paid().map((q) => q.fields)).toEqual([{ campaign_key: KEY }]);
  });

  test.each<[unknown, RegExp]>([
    ["one time", /It does not repeat\./], ["every month", /repeats every month/],
    [null, /how often it repeats is not known.*may repeat until it is paused/i], ["", /may repeat until it is paused/], ["sometimes", /may repeat until it is paused/],
  ])("a frequency of %p", async (frequency, expected) => {
    answers[LIST] = () => listed({ status: "paused", frequency });
    const r = await call(["resume", KEY]);
    expect(r.code).toBe(4);
    expect(r.stderr).toMatch(expected);
    expect(paid()).toHaveLength(0);
  });

  test.each(["scheduled", "running"])("one that is %s already is not asked about or sent", async (status) => {
    answers[LIST] = () => listed({ status });
    const r = await call(["resume", KEY], TERMINAL);
    expect(r).toMatchObject({ code: 4, stdout: "" });
    expect(r.stderr).toContain("Nothing was sent");
    expect(requests).toHaveLength(1);
    expect(paid()).toHaveLength(0);
  });

  test("sends a date and time, and says when they were not used", async () => {
    const r = await call(["resume", KEY, "--start-date", "2026-03-01", "--start-time", "10:30 pm", "--yes"]);
    expect(r.code).toBe(0);
    expect(sent(RESUME)[0].fields).toEqual({ campaign_key: KEY, start_date: "03/01/2026", start_time: "10:30 PM" });
    expect(r.stderr).toContain("The next run is due on 2026-03-01 at 10:30 PM");
    expect(r.stderr).toContain("a run may follow sooner");
    expect(r.stderr).toMatch(/not the date you gave/);
    expect(paid()).toHaveLength(1);
  });

  test("a date that was used gets no such warning", async () => {
    const r = await call(["resume", KEY, "--start-date", "2026-01-16", "--start-time", "4:46 PM", "--yes"]);
    expect(r.stderr).not.toContain("not the date you gave");
    expect(paid()).toHaveLength(1);
  });

  test("a date that may have come says a run may follow right away", async () => {
    const r = await call(["resume", KEY, "--start-date", "2026-01-10", "--start-time", "9:00 AM", "--yes"]);
    expect(r.stderr).toContain("may run right away");
    expect(paid()).toHaveLength(1);
  });

  test.each([
    [["--start-date", "2026-03-01"], 2], [["--start-time", "9:00 AM"], 2], [["--start-date", "2026-02-30", "--start-time", "9:00 AM"], 2],
    [["--start-date", "2026-03-01", "--start-time", "9"], 2], [["--max-credits", "299"], 4],
  ])("%p exits %d and sends nothing", async (more, code) => {
    expect((await call(["resume", KEY, "--yes", ...more])).code).toBe(code);
    expect(paid()).toHaveLength(0);
  });

  test("without approval, or not in the list, nothing is sent", async () => {
    expect((await call(["resume", KEY])).code).toBe(4);
    expect((await call(["resume", "other", "--yes"])).code).toBe(1);
    expect(paid()).toHaveLength(0);
  });

  test("a cost in the list is held to the limit", async () => {
    answers[LIST] = () => listed({ status: "paused", credits_per_run: 300 });
    expect((await call(["resume", KEY, "--max-credits", "299"])).code).toBe(4);
    expect(paid()).toHaveLength(0);
    expect((await call(["resume", KEY, "--max-credits", "300"])).code).toBe(0);
    expect(paid()).toHaveLength(1);
  });

  test.each<[string, Answer, number]>([
    ["already active", () => said("This campaign is already active and scheduled."), 1],
    ["too few credits", () => said("You do not have enough credits to resume this campaign."), 4],
    ["a server error", () => refused(500, "Broken."), 5],
    ["a dropped connection", dropped, 5],
  ])("%s", async (_name, answer, code) => {
    answers[RESUME] = answer;
    const r = await call(["resume", KEY, "--yes"]);
    expect(r).toMatchObject({ code, stdout: "" });
    if (code === 5) expect(r.stderr).toContain("localfalcon campaigns list --all");
    expect(paid()).toHaveLength(1);
  });

  test("a next run that cannot be read does not make it a failure", async () => {
    answers[LIST] = (_r, n) => (n ? refused(500, "Broken.") : listed({ status: "paused" }));
    const r = await call(["resume", KEY, "--yes"]);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual({ campaign_key: KEY, name: "Weekly", status: "scheduled" });
    expect(paid()).toHaveLength(1);
  });
});

test.each([["create", CREATE, create({}, "--yes")], ["run", RUN, ["run", KEY, "--yes"]], ["resume", RESUME, ["resume", KEY, "--yes"]]])(
  "%s is sent once after too many requests, and its reads are tried again",
  async (name, path, argv) => {
    let reads = 0;
    answers[LIST] = () => (reads++ ? listed(name === "resume" ? { status: "paused" } : {}) : refused(429, "Too many requests."));
    answers[path] = () => refused(429, "Too many requests.");
    expect(await call(argv)).toMatchObject({ code: 1, stdout: "" });
    expect(paid()).toHaveLength(1);
    if (name !== "create") expect(reads).toBeGreaterThan(1);
  },
);

test("the examples are accepted", async () => {
  const example = join(folder, "campaign.json");
  writeFileSync(example, JSON.stringify({ name: "x", placeId: PLACE, keyword: "pizza", gridSize: "3", radius: "1", frequency: "one-time", startDate: "2026-02-01", startTime: "9:00 AM" }));
  for (const command of commands.filter((c) => c.path[0] === "campaigns" && c.path[1] !== "list" && c.path[1] !== "get")) {
    expect(command.menu).toBe("Campaigns");
    for (const text of command.examples) {
      requests.length = 0;
      answers[LIST] = readings("running", "scheduled");
      if (command.path[1] === "resume") answers[LIST] = (_r, n) => listed({ status: n ? "scheduled" : "paused" });
      const argv = text.match(/"[^"]*"|\S+/g)!.slice(2).map((word) => word.replaceAll('"', "").replace(/^campaign\.json$/, example));
      expect([text, (await call(argv, { ...TERMINAL, ask: async () => "y" })).code]).toEqual([text, 0]);
    }
  }
});

test("a missing key is asked for in the same words, and help says where it is", async () => {
  for (const name of ["get", "run", "wait", "resume", "pause"]) {
    expect((await call([name])).stderr).toBe("Give a campaign key.\n");
    expect((await call([name, "--help"])).stdout).toMatch(/report_key.*localfalcon campaigns list/);
  }
});

test("help says that a keyword cannot contain a comma, and what --max-credits covers", async () => {
  const { stdout } = await call(["create", "--help"]);
  expect(stdout).toMatch(/--keyword.*comma/);
  expect(stdout).toMatch(/--max-credits.*one run.*neither later runs nor what auto recharge/);
  expect((await call(["run", "--help"])).stdout).toMatch(/--timeout.*default 60m/);
});
