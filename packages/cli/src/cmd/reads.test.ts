import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { noWaiting } from "../testClock.js";

// External I/O is replaced at the HTTP boundary: no test can reach the live API.
type Request = { url: URL; fields: Record<string, string> };
type Reply = { status?: number; body: unknown };
const requests: Request[] = [];
let answer: (request: Request, index: number) => Reply;
mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { body?: unknown }) => {
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) if (key !== "request_source") fields[key] = String(value);
    }
    const request = { url: new URL(String(url)), fields };
    requests.push(request);
    const { status = 200, body } = answer(request, requests.length - 1);
    return { ok: status < 300, status, text: async () => JSON.stringify(body) };
  },
}));
const { commands, run } = await import("../commands.js");
const { listAll } = await import("./shared.js");
const { testIo } = await import("../testIo.js");
const fields = await import("../fields.js");

const PLACE = "ChIJexample123abc456";
const KEY = "1a2b3c4d5e6f7a8";
const ok = (data: unknown): Reply => ({ body: { code: 200, success: true, message: false, data } });
const returns = (data: unknown) => { answer = () => ok(data); };

beforeAll(noWaiting.begin);
afterAll(noWaiting.end);
beforeEach(() => { returns({}); });
afterEach(() => {
  for (const { url } of requests) expect(url.hostname).toBe("api.localfalcon.com");
  requests.length = 0;
});

async function call(argv: string[], over: Parameters<typeof testIo>[0] = {}) {
  const { io, written } = testIo({ env: { LOCAL_FALCON_API_KEY: "test-only-key" }, ...over });
  const code = await run(argv, io);
  return { code, ...written };
}
const json = (r: { stdout: string }) => JSON.parse(r.stdout);

const item = { report_key: KEY, place_id: PLACE, extra: "kept", location: { name: "Cafe", address: "1 Main St" } };

// The shared client keeps only known fields of location groups and location reports.
const narrowed: Record<string, object> = {
  "locations list --query cafe": { ...item, name: "Cafe" },
  "locations groups --query north --place-ids": { key: "g1", name: "North", type: "parent", location_count: 2, place_ids: [PLACE], date_created: "2026-01-01" },
  "reports list --type location": { report_key: KEY, location: { name: "Cafe" }, keywords: ["pizza"], avg_arp: "2.00" },
};

/** Command line, endpoint, data returned, form fields that must be sent. */
const LISTS: [string, string, (items: object[]) => object, Record<string, string>][] = [
  ["locations list --query cafe", "/v1/locations/", (locations) => ({ locations }), { query: "cafe", limit: "25" }],
  ["locations groups --query north --place-ids", "/v1/location-groups/", (groups) => ({ groups }), { query: "north", limit: "25" }],
  ["campaigns list", "/v1/campaigns/", (reports) => ({ reports }), { limit: "25" }],
  ["reports list", "/v1/reports/", (reports) => ({ reports }), { limit: "25" }],
  ["reports list --type trend", "/v1/trend-reports/", (reports) => ({ reports }), { limit: "25" }],
  ["reports list --type competitor", "/v1/competitor-reports/", (reports) => ({ reports }), { limit: "25" }],
  ["reports list --type keyword", "/v1/keyword-reports/", (reports) => ({ reports }), { limit: "25" }],
  ["reports list --type location", "/v1/location-reports/", (reports) => ({ reports }), { limit: "25" }],
  ["reviews-analysis list", "/v1/reviews/", (reports) => ({ reports }), { limit: "25" }],
  ["autoscans list", "/v1/autoscans/", (autoscans) => ({ autoscans }), { limit: "25" }],
  ["guard list", "/v1/guard/", (reports) => ({ reports }), { limit: "25" }],
  ["help-articles search grid size", "/v2/knowledge-base/", (articles) => ({ articles }), {}],
  [`gbp reviews --place-id ${PLACE}`, "/v2/gbp/reviews/", (reviews) => ({ locations: [{ place_id: PLACE, reviews }] }), { place_id: PLACE, limit: "25" }],
  [`gbp posts --place-id ${PLACE}`, "/v2/gbp/posts/", (posts) => ({ posts }), { place_id: PLACE, limit: "25" }],
  [`gbp media --place-id ${PLACE}`, "/v2/gbp/media/", (media) => ({ media }), { place_id: PLACE, limit: "25" }],
  [`gbp customer-media --place-id ${PLACE}`, "/v2/gbp/customer-media/", (media) => ({ media }), { place_id: PLACE, limit: "25" }],
  [`gbp services --place-id ${PLACE}`, "/v2/gbp/services/", (services) => ({ services }), { place_id: PLACE }],
  [`gbp attributes --place-id ${PLACE}`, "/v2/gbp/attributes/", (attributes) => ({ attributes }), { place_id: PLACE }],
  [`gbp links --place-id ${PLACE}`, "/v2/gbp/links/", (links) => ({ links }), { place_id: PLACE, limit: "25" }],
];

describe("lists", () => {
  test.each(LISTS)("%s", async (line, path, data, sent) => {
    const given = narrowed[line] ?? item;
    returns(data([given]));
    const r = await call(line.split(" "));
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0].url.pathname).toBe(path);
    expect(requests[0].fields).toEqual(expect.objectContaining(sent));
    // JSON keeps the whole item, not just the table's columns, and not the API's wrapper.
    expect(json(r)).toEqual([given]);

    requests.length = 0;
    const csv = await call([...line.split(" "), "--format", "csv"]);
    expect(csv.code).toBe(0);
    expect(csv.stdout.split("\r\n")).toHaveLength(3);
  });

  test.each([
    ["locations groups", "groups", [{ key: "g1" }, { key: "g2" }]],
    [`gbp services --place-id ${PLACE}`, "services", [{ name: "a" }, { name: "b" }]],
    [`gbp attributes --place-id ${PLACE}`, "attributes", [{ name: "a" }, { name: "b" }]],
  ])("%s takes --limit and --all", async (line, name, items) => {
    returns({ [name]: items });
    const one = await call([...line.split(" "), "--limit", "1"]);
    expect(json(one)).toHaveLength(1);
    expect(one.stderr).toContain("--all");
    const all = await call([...line.split(" "), "--all"]);
    expect(json(all)).toHaveLength(2);
    expect(all.stderr).toBe("");
  });

  test("campaigns show when they last ran and run next as dates, or nothing", async () => {
    const dates = { last_run: "1767000000", last_run_date: "12/29/2025 4:20 AM", next_run: "1768600000", next_run_date: "1/16/2026 4:46 PM" };
    const none = { report_key: "b", name: "New", status: "paused", last_run: false, last_run_date: false, next_run: false, next_run_date: false };
    returns({ reports: [{ report_key: "a", name: "Weekly", status: "scheduled", ...dates }, none] });
    const csv = await call(["campaigns", "list", "--format", "csv"]);
    expect(csv.stdout).toBe("name,report_key,status,last_run_date,next_run_date\r\nWeekly,a,scheduled,12/29/2025 4:20 AM,1/16/2026 4:46 PM\r\nNew,b,paused,,\r\n");
    expect(json(await call(["campaigns", "list"]))[1]).toEqual(none);
  });

  test("help search sends the words and the page size", async () => {
    returns({ articles: [] });
    await call(["help-articles", "search", "grid", "size"]);
    expect(requests[0].url.searchParams.get("q")).toBe("grid size");
    expect(requests[0].url.searchParams.get("limit")).toBe("25");
  });

  test("a table shows nested columns", async () => {
    returns({ reports: [item] });
    const r = await call(["reports", "list"], { stdoutTty: true });
    expect(r.stdout).toContain("location.name");
    expect(r.stdout).toContain("Cafe");
    expect(r.stdout).not.toContain("kept");
  });

  test("an empty list prints an empty list", async () => {
    returns({ locations: [], next_token: false });
    const r = await call(["locations", "list"]);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual([]);
  });

  test("a reply without the list is a failure", async () => {
    returns({ something: "else" });
    const r = await call(["locations", "list"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
  });

  test("metrics lists one row for each day and keeps the totals in JSON", async () => {
    const data = { place_id: PLACE, metrics: ["CALL_CLICKS"], totals: { CALL_CLICKS: 3 }, days: [{ date: "2026-01-01", metrics: { CALL_CLICKS: 3 } }] };
    returns(data);
    expect(json(await call(["gbp", "metrics", "--place-id", PLACE]))).toEqual(data);
    const csv = await call(["gbp", "metrics", "--place-id", PLACE, "--format", "csv"]);
    expect(csv.stdout).toBe("date,CALL_CLICKS\r\n2026-01-01,3\r\n");
  });

  test("reviews that could not be read are a failure", async () => {
    returns({ locations: [{ place_id: PLACE, error: "GBP_NOT_LINKED", message: "This location is not connected.", reviews: [] }] });
    const r = await call(["gbp", "reviews", "--place-id", PLACE]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("This location is not connected.");
  });
});

/** Every page is full, and `next` says whether another follows. */
const pages = (next: (index: number) => string | false) => {
  answer = (request, index) => ok({
    reports: Array.from({ length: Number(request.fields.limit) }, (_, i) => ({ report_key: `p${index}-${i}` })),
    next_token: next(index),
  });
};

describe("paging", () => {
  test("says there is more when the limit cuts the list short", async () => {
    pages(() => "more");
    const r = await call(["reports", "list"]);
    expect(r.code).toBe(0);
    expect(json(r)).toHaveLength(25);
    expect(r.stderr).toContain("--all");
  });

  test("a limit over 100 is collected over several pages", async () => {
    pages((i) => `t${i}`);
    const r = await call(["reports", "list", "--limit", "150"]);
    expect(json(r)).toHaveLength(150);
    expect(requests.map((q) => q.fields.limit)).toEqual(["100", "100"]);
    expect(requests[1].fields.next_token).toBe("t0");
  });

  test("--all follows next_token to the end", async () => {
    pages((i) => (i < 2 ? `t${i}` : false));
    const r = await call(["reports", "list", "--all"]);
    expect(r.code).toBe(0);
    expect(json(r)).toHaveLength(300);
    expect(r.stderr).toBe("");
  });

  test("a repeated token stops with nothing printed", async () => {
    pages(() => "same");
    const r = await call(["reports", "list", "--all"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(requests).toHaveLength(2);
  });

  test.each([[500], [401]])("a later page that fails with %i prints nothing and exits 1", async (status) => {
    answer = (_, i) => (i === 0
      ? ok({ reports: [item], next_token: "t" })
      : { status, body: { code: status, success: false, message: "No." } });
    const r = await call(["reports", "list", "--all"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("incomplete");
  });

  test("listAll trims to the limit and stops asking", async () => {
    let asked = 0;
    const items = await listAll(async () => ({ items: [++asked, ++asked], next: `t${asked}` }), 3);
    expect(items).toEqual([1, 2, 3]);
    expect(asked).toBe(4);
  });

  test("guard asks for at least three", async () => {
    returns({ reports: [item, item, item] });
    const r = await call(["guard", "list", "--limit", "1"]);
    expect(requests[0].fields.limit).toBe("3");
    expect(json(r)).toHaveLength(1);
  });

  test("reviews are asked for 50 at a time", async () => {
    returns({ locations: [{ place_id: PLACE, reviews: [] }] });
    await call(["gbp", "reviews", "--place-id", PLACE, "--all"]);
    expect(requests[0].fields.limit).toBe("50");
  });

  test.each([["0"], ["-5"], ["2.5"], ["ten"], [""]])("--limit %p is bad usage", async (limit) => {
    const r = await call(["reports", "list", `--limit=${limit}`]);
    expect(r.code).toBe(2);
    expect(requests).toHaveLength(0);
  });

  test("--limit with --all is bad usage", async () => {
    const r = await call(["reports", "list", "--limit", "5", "--all"]);
    expect(r.code).toBe(2);
    expect(requests).toHaveLength(0);
  });
});

describe("report filters", () => {
  test("scan filters are sent, with dates as the API reads them", async () => {
    returns({ reports: [] });
    const r = await call(["reports", "list", "--place-id", PLACE, "--keyword", "pizza", "--campaign", KEY, "--platform", "google", "--start", "2026-01-31", "--end", "2026-02-28"]);
    expect(r.code).toBe(0);
    expect(requests[0].fields).toEqual({ limit: "25", place_id: PLACE, keyword: "pizza", campaign_key: KEY, platform: "google", start_date: "01/31/2026", end_date: "02/28/2026" });
  });

  test("competitor dates are sent as YYYY-MM-DD", async () => {
    returns({ reports: [] });
    await call(["reports", "list", "--type", "competitor", "--start", "2026-01-31"]);
    expect(requests[0].fields.start_date).toBe("2026-01-31");
  });

  test.each([
    ["trend", "--campaign", KEY],
    ["competitor", "--platform", "google"],
    ["competitor", "--campaign", KEY],
    ["keyword", "--place-id", PLACE],
    ["keyword", "--platform", "google"],
    ["location", "--campaign", KEY],
    ["location", "--platform", "google"],
  ])("%s reports refuse %s", async (type, option, value) => {
    const r = await call(["reports", "list", "--type", type, option, value]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(option);
    expect(requests).toHaveLength(0);
  });

  test.each([["2026-02-30"], ["2026-13-01"], ["01/02/2026"], ["2026-1-2"], [""]])("the date %p is bad usage", async (date) => {
    expect((await call(["reports", "list", `--start=${date}`])).code).toBe(2);
    expect((await call(["campaigns", "get", KEY, `--run=${date}`])).code).toBe(2);
    expect(requests).toHaveLength(0);
  });

  test.each([["--campaign=../x"], ["--place-id=a b"], ["--keyword="]])("%s is bad usage", async (option) => {
    expect((await call(["reports", "list", option])).code).toBe(2);
    expect(requests).toHaveLength(0);
  });
});

describe("one report", () => {
  const GETS: [string, string, string][] = [
    ["scan", `/v1/reports/${KEY}`, fields.REPORT_SUMMARY_FIELDMASK],
    ["trend", `/v1/trend-reports/${KEY}`, fields.TREND_SUMMARY_FIELDMASK],
    ["competitor", `/v1/competitor-reports/${KEY}`, fields.COMPETITOR_SUMMARY_FIELDMASK],
    ["keyword", `/v1/keyword-reports/${KEY}`, fields.KEYWORD_SUMMARY_FIELDMASK],
    ["location", `/v1/location-reports/${KEY}`, fields.LOCATION_SUMMARY_FIELDMASK],
  ];

  test.each(GETS)("%s: asks for the summary fields", async (type, path, mask) => {
    returns({ keyword: "pizza" });
    const r = await call(["reports", "get", KEY, "--type", type]);
    expect(r.code).toBe(0);
    expect(requests[0].url.pathname).toBe(path);
    expect(requests[0].url.searchParams.get("fieldmask")).toBe(mask);
    expect(json(r).keyword).toBe("pizza");
    expect(json(r).success).toBeUndefined();
  });

  test.each(GETS)("%s: --fields replaces them", async (type) => {
    returns({ keyword: "pizza" });
    await call(["reports", "get", KEY, "--type", type, "--fields", "keyword"]);
    expect(requests[0].url.searchParams.get("fieldmask")).toBe("keyword");
  });

  test("--full asks for everything, data_points included", async () => {
    returns({ keyword: "pizza", data_points: [1] });
    const r = await call(["reports", "get", KEY, "--full"]);
    expect(requests[0].url.searchParams.has("fieldmask")).toBe(false);
    expect(json(r).data_points).toEqual([1]);

    requests.length = 0;
    returns({ businesses: [{ name: "Cafe", data_points: [1] }] });
    const competitor = await call(["reports", "get", KEY, "--full", "--type", "competitor"]);
    expect(requests[0].url.searchParams.get("fieldmask")).toBe("*,data_points");
    expect(json(competitor).businesses[0].data_points).toEqual([1]);
  });

  test("a trend report keeps the key it was asked for", async () => {
    returns({ keyword: "pizza" });
    expect(json(await call(["reports", "get", KEY, "--type", "trend"])).report_key).toBe(KEY);
  });

  test.each(GETS)("%s: an empty reply is a failure", async (type) => {
    returns([]);
    const r = await call(["reports", "get", KEY, "--type", type]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
  });

  test("a report still processing prints its key and exits 7", async () => {
    answer = () => ({ status: 202, body: { code: 202, success: true, data: { report_key: KEY, keyword: "pizza" } } });
    const r = await call(["reports", "get", KEY]);
    expect(r.code).toBe(7);
    expect(json(r)).toEqual({ report_key: KEY, status: "processing" });
    expect(r.stderr).toContain("still processing");
    expect(r.stdout + r.stderr).not.toMatch(/_mcp|LocalFalcon/);
  });

  test("only connected locations can be listed", async () => {
    returns({ locations: [{ name: "Cafe", place_id: PLACE }] });
    await call(["locations", "list", "--connected"]);
    await call(["locations", "list", "--connected", "--query", "cafe"]);
    await call(["locations", "list"]);
    expect(requests.map((r) => r.fields.gbp_linked)).toEqual(["true", "true", undefined]);
  });

  test("a location search leaves out what does not match, and ends there", async () => {
    const other = { name: "Shoe Shop", address: "2 Main St", place_id: "ChIJother" };
    answer = () => ({ body: { code: 200, success: true, data: { locations: [other], next_token: "p2" } } });
    const none = await call(["locations", "list", "--query", "zzz"]);
    expect(none).toMatchObject({ code: 0, stderr: "" });
    expect(json(none)).toEqual([]);
    expect(requests).toHaveLength(1);

    const cafe = { name: "Joe's Cafe", address: "1 Main St", place_id: "ChIJabc-9_defGHI456jkl" };
    for (const [query, sent] of [["joe's", "joe"], ["CAFE", "CAFE"], [cafe.place_id, "defGHI456jkl"]]) {
      requests.length = 0;
      answer = () => ({ body: { code: 200, success: true, data: { locations: [cafe, other], next_token: false } } });
      expect(json(await call(["locations", "list", "--query", query]))).toEqual([cafe]);
      expect(requests[0].fields.query).toBe(sent);
    }
  });

  test("text the search cannot match is looked for on every page", async () => {
    const cafe = { name: "カフェ", address: "1 Main St", place_id: "ChIJabc" };
    const pages = [{ locations: [{ ...cafe, name: "Shoe Shop" }], next_token: "p2" }, { locations: [cafe], next_token: false }];
    answer = () => ({ body: { code: 200, success: true, data: pages[requests.length - 1] } });
    expect(json(await call(["locations", "list", "--query", "カフェ"]))).toEqual([cafe]);
    expect(requests).toHaveLength(2);
  });

  test("the place IDs of a group are left out unless asked for", async () => {
    returns({ groups: [{ key: "g1", name: "North", type: "parent", location_count: 1, place_ids: [PLACE], date_created: "2026-01-01" }] });
    const r = await call(["locations", "groups"]);
    expect(json(r)[0]).toMatchObject({ key: "g1", location_count: 1 });
    expect(r.stdout).not.toContain("place_ids");
  });

  test("a reviews analysis table has the key to get it with", async () => {
    returns({ reports: [{ report_key: KEY, reviews_key: "r1", name: "Weekly" }] });
    expect((await call(["reviews-analysis", "list", "--format", "csv"])).stdout).toContain(KEY);
  });

  test("a summary field that a report does not have gives no warning", async () => {
    answer = () => ({ body: { code: 200, success: true, data: { keyword: "pizza" }, field_mask_warnings: { exceptions: ["solv"] } } });
    expect(await call(["reports", "get", KEY])).toMatchObject({ code: 0, stderr: "" });
  });

  test("field warnings go to stderr", async () => {
    for (const type of ["scan", "keyword"]) {
      answer = () => ({ body: { code: 200, success: true, data: { keyword: "pizza" }, field_mask_warnings: { exceptions: ["nope"] } } });
      const r = await call(["reports", "get", KEY, "--type", type, "--fields", "keyword,nope"]);
      expect(r.stderr).toContain("nope");
      expect(json(r)).toEqual({ keyword: "pizza" });
    }
  });

  test("notes meant for AI tools are never printed", async () => {
    returns({ keyword: "pizza", nested: [{ _mcp_note: "x", a: 1 }], _mcp_note: "x" });
    const r = await call(["reports", "get", KEY]);
    expect(r.stdout).not.toContain("_mcp");
    expect(json(r).nested).toEqual([{ a: 1 }]);
  });

  test.each([
    [["reports", "get"]],
    [["reports", "get", KEY, KEY]],
    [["reports", "get", "../account"]],
    [["reports", "get", KEY, "--fields", "keyword", "--full"]],
    [["reports", "get", KEY, "--fields="]],
    [["campaigns", "get"]],
    [["campaigns", "get", "a/b"]],
    [["reviews-analysis", "get", "a?b"]],
  ])("%p is bad usage", async (argv) => {
    const r = await call(argv);
    expect(r.code).toBe(2);
    expect(requests).toHaveLength(0);
  });

  test("two keys say that one at a time is supported", async () => {
    expect((await call(["reports", "get", KEY, KEY])).stderr).toContain("Only one report key at a time is supported.");
  });
});

describe("other single reads", () => {
  test.each([
    [`campaigns get ${KEY} --run 2026-02-28`, `/v1/campaigns/${KEY}`],
    [`reviews-analysis get ${KEY}`, `/v1/reviews/${KEY}`],
    [`guard get ${PLACE}`, `/v1/guard/${PLACE}`],
    ["help-articles get KB70", "/v2/knowledge-base/70"],
    [`gbp profile --place-id ${PLACE}`, "/v2/gbp/location/"],
    [`gbp verification --place-id ${PLACE}`, "/v2/gbp/verification/"],
    [`gbp google-updates --place-id ${PLACE}`, "/v2/gbp/google-updated/"],
  ])("%s", async (line, path) => {
    returns({ title: "Cafe" });
    const r = await call(line.split(" "));
    expect(r.code).toBe(0);
    expect(requests[0].url.pathname).toBe(path);
    expect(json(r)).toEqual({ title: "Cafe" });
  });

  test.each<[string, string | null]>([
    [`campaigns get ${KEY}`, fields.CAMPAIGN_SUMMARY_FIELDMASK],
    [`reviews-analysis get ${KEY}`, null],
    [`guard get ${PLACE}`, null],
  ])("%s takes --fields and --full", async (line, summary) => {
    returns({ name: "Weekly" });
    const mask = () => requests.at(-1)!.url.searchParams.get("fieldmask") ?? requests.at(-1)!.fields.fieldmask ?? null;
    for (const [more, expected] of [[[], summary], [["--fields", "name,status"], "name,status"], [["--full"], null]] as const) {
      expect((await call([...line.split(" "), ...more])).code).toBe(0);
      expect(mask()).toBe(expected);
    }
    requests.length = 0;
    expect((await call([...line.split(" "), "--full", "--fields", "name"])).code).toBe(2);
    expect((await call([...line.split(" "), "--fields="])).code).toBe(2);
    expect(requests).toHaveLength(0);
  });

  test("a campaign's summary is what the server recommends, and the figure for AI scans", async () => {
    const server = await Bun.file(new URL("../../../../server.ts", import.meta.url)).text();
    expect(fields.CAMPAIGN_SUMMARY_FIELDMASK).toContain(",solv,saiv,");
    expect(server).toContain(`Recommended fieldmask for overview: "${fields.CAMPAIGN_SUMMARY_FIELDMASK.replace("saiv,", "")}"`);
  });

  test("help for one that returns everything by itself does not speak of a summary", async () => {
    for (const name of ["reviews-analysis", "guard"]) {
      const { stdout } = await call([name, "get", "--help"]);
      expect(stdout).toContain("instead of everything");
      expect(stdout).not.toMatch(/the summary/);
    }
    expect((await call(["campaigns", "get", "--help"])).stdout).toContain("instead of the summary");
  });

  const analysis = (status: string) => ({ type: "reviews", report: { reviews_key: "r1", name: "Weekly", status }, places: { [PLACE]: { name: "Cafe" } } });

  test("a reviews analysis is returned whole", async () => {
    returns(analysis("complete"));
    const r = await call(["reviews-analysis", "get", KEY]);
    expect(r.code).toBe(0);
    expect(json(r)).toEqual(analysis("complete"));
  });

  test.each(["processing", "pending"])("a reviews analysis whose report is %s exits 7", async (status) => {
    returns(analysis(status));
    const r = await call(["reviews-analysis", "get", KEY]);
    expect(r.code).toBe(7);
    expect(json(r)).toEqual({ report_key: KEY, status });
  });

  // What is left of a reply when none of the fields asked for are in it.
  test.each(["reports get", "reports get --type keyword", "campaigns get", "reviews-analysis get", "guard get"])("%s: a reply without any field is not a result", async (line) => {
    const argv = [...line.split(" "), line.startsWith("guard") ? PLACE : KEY];
    answer = () => ({ body: { code: 200, success: true, data: [], field_mask_warnings: { exceptions: ["nope", "other"] } } });
    expect(await call(argv)).toMatchObject({ code: 1, stdout: "" });
    const r = await call([...argv, "--fields", "nope,other"]);
    expect(r).toMatchObject({ code: 2, stdout: "" });
    expect(r.stderr).toContain("--fields has only unknown fields: nope, other.");
  });

  test("a campaign run date is sent", async () => {
    returns({ name: "Weekly" });
    await call(["campaigns", "get", KEY, "--run", "2026-02-28"]);
    expect(requests[0].url.searchParams.get("run")).toBe("2026-02-28");
  });

  test.each([["a/../../account"], ["x?fieldmask=1"], ["x#y"], ["%2e%2e"]])("the place ID %p cannot change the request path", async (id) => {
    returns({ changes: [] });
    await call(["guard", "get", id]);
    expect(requests[0].url.pathname).toBe(`/v1/guard/${encodeURIComponent(id)}`);
    expect([...requests[0].url.searchParams.keys()]).toEqual(["request_source"]);
  });

  test.each([["."], [".."], [""], ["a b"], ["a\u0007b"], ["x".repeat(513)]])("the place ID %p is bad usage", async (id) => {
    expect((await call(["guard", "get", id])).code).toBe(2);
    expect(requests).toHaveLength(0);
  });

  test.each([["../account"], ["7/8"], ["KB"]])("the article ID %p is bad usage", async (id) => {
    expect((await call(["help-articles", "get", id])).code).toBe(2);
    expect(requests).toHaveLength(0);
  });

  test("an unmonitored location does not name AI tools", async () => {
    answer = () => ({ status: 404, body: { code: 404, success: false, message: "Not available." } });
    const r = await call(["guard", "get", PLACE]);
    expect(r.code).toBe(1);
    expect(r.stderr).not.toMatch(/LocalFalcon|FalconGuard[A-Z]?/);
  });
});

describe("locations add", () => {
  beforeEach(() => {
    answer = () => ({ body: { code: 200, success: true, message: "Your location has been added", data: [] } });
  });

  test("a place that cannot be found is a failure, unless it is saved", async () => {
    const saved = { name: "Cafe", place_id: PLACE };
    for (const [locations, code] of [[[], 1], [[saved], 0]] as const) {
      requests.length = 0;
      answer = () => ({ body: { code: 200, success: true, message: "Business Location may already exist in your account or cannot be found.", data: requests.length > 1 ? { locations } : [] } });
      const r = await call(["locations", "add", PLACE]);
      expect(r.code).toBe(code);
      expect(r.stdout + r.stderr).toContain(code ? "nothing was saved" : "already saved");
    }
  });

  test("sends the platform and ID", async () => {
    const r = await call(["locations", "add", PLACE]);
    expect(r.code).toBe(0);
    expect(requests[0].url.pathname).toBe("/v2/locations/add");
    expect(requests[0].fields).toEqual({ platform: "google", place_id: PLACE });
    expect(json(r)).toEqual({ place_id: PLACE, platform: "google", message: "Your location has been added" });
  });

  test("sends Apple's name and position", async () => {
    const r = await call(["locations", "add", "I12AB", "--platform", "apple", "--name", "Cafe", "--lat", "40.7", "--lng", "-73.98"]);
    expect(r.code).toBe(0);
    expect(requests[0].fields).toEqual({ platform: "apple", place_id: "I12AB", name: "Cafe", lat: "40.7", lng: "-73.98" });
  });

  test("sends a coordinate of zero in a form the API does not take as missing", async () => {
    await call(["locations", "add", "I12AB", "--platform", "apple", "--name", "Cafe", "--lat", "0", "--lng", "-0.0"]);
    expect(requests[0].fields).toMatchObject({ lat: "0.0", lng: "0.0" });
  });

  test.each([["--name"], ["--lat"], ["--lng"]])("Apple requires %s", async (missing) => {
    const given = { "--name": "Cafe", "--lat": "40.7", "--lng": "-73.98" };
    const argv = Object.entries(given).filter(([option]) => option !== missing).flat();
    const r = await call(["locations", "add", "I12AB", "--platform", "apple", ...argv]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(missing);
    expect(requests).toHaveLength(0);
  });

  test.each([["--lat=north"], ["--lat=91"], ["--lng=181"]])("%s is bad usage", async (option) => {
    expect((await call(["locations", "add", PLACE, option])).code).toBe(2);
    expect(requests).toHaveLength(0);
  });
});

test("every command has a summary, option help and an example, and the headings are in order", () => {
  for (const command of commands) {
    expect(command.summary).not.toBe("");
    for (const option of Object.values(command.options)) expect(option.help).not.toBe("");
    expect(command.examples[0]).toStartWith(`localfalcon ${command.path.join(" ")}`);
  }
  expect([...new Set(commands.map((c) => c.menu))]).toEqual(
    ["Scans", "Campaigns", "Reports", "Reviews and profile", "Locations", "Falcon Guard", "Help articles", "Account"],
  );
});

test("every example is accepted", async () => {
  answer = () => ok({ reports: [], locations: [], groups: [], autoscans: [], articles: [], posts: [], media: [], services: [], attributes: [], links: [], days: [], metrics: [], title: "x" });
  for (const command of commands.filter((c) => c.menu !== "Account" && c.menu !== "Scans" && !c.credits && !c.options["dry-run"] && !["reviews", "wait"].includes(c.path[1]))) {
    for (const example of command.examples) {
      const argv = example.match(/"[^"]*"|\S+/g)!.slice(1).map((word) => word.replaceAll('"', ""));
      // The map is for a terminal.
      const over = argv.includes("--map") ? { stdinTty: true, stdoutTty: true, stderrTty: true } : {};
      expect([example, (await call(argv, over)).code]).toEqual([example, 0]);
    }
  }
});

describe("trend fields", () => {
  const get = (chosen: string) => call(["reports", "get", KEY, "--type", "trend", "--fields", chosen]);

  test.each([
    ["arp,solv", "arp, solv"],
    ["public_url", "public_url"],
    ["keyword,report_key", "report_key"],
    ["location.name,platform.x", "platform.x"],
  ])("--fields %s names what a trend report does not keep", async (chosen, named) => {
    const r = await get(chosen);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(`cannot include ${named}.`);
    expect(r.stderr).toContain("localfalcon reports list --type trend");
    expect(requests).toHaveLength(0);
  });

  test("an AI trend report keeps the AI score of each scan, and a map one its own", async () => {
    returns({ keyword: "pizza", scans: [{ report_key: "r1", saiv: "12.50" }, { report_key: "r2", solv: "40.00" }] });
    expect(JSON.parse((await get("keyword,scans")).stdout).scans).toEqual([{ report_key: "r1", saiv: "12.50" }, { report_key: "r2", solv: "40.00" }]);
  });

  test("a field that is there but empty is a result", async () => {
    returns({ insights: null });
    expect((await call(["reports", "get", KEY, "--fields", "insights"])).code).toBe(0);
    returns({ keyword: null });
    expect(await get("keyword")).toMatchObject({ code: 0, stdout: expect.stringContaining('"keyword": null') });
  });

  test("every name a trend report keeps is accepted", async () => {
    returns({ keyword: "pizza" });
    const r = await get("id,last_date,keyword,location.name,ai_analysis,lat,lng,grid_size,radius,measurement,scan_count,points,pdf,locations,scans.*.arp");
    expect(r.code).toBe(0);
  });

  test("other report types take any field", async () => {
    returns({ arp: "2" });
    expect((await call(["reports", "get", KEY, "--fields", "arp"])).code).toBe(0);
  });

  test("help says where the ranking figures are", async () => {
    const r = await call(["reports", "get", "--help"]);
    expect(r.stdout).toContain("localfalcon reports list --type trend");
    expect(r.stdout).toContain("scans");
  });
});

describe("metrics days", () => {
  test.each([[{ place_id: PLACE }], [{ place_id: PLACE, daily: [] }], [{ place_id: PLACE, days: {} }]])("%p is not read as no days", async (data) => {
    returns(data);
    for (const format of ["csv", "json"]) {
      const r = await call(["gbp", "metrics", "--place-id", PLACE, "--format", format]);
      expect(r.code).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("could not be read");
    }
  });

  test("no days is a result", async () => {
    returns({ place_id: PLACE, days: [] });
    const r = await call(["gbp", "metrics", "--place-id", PLACE]);
    expect(r.code).toBe(0);
    expect(json(r).days).toEqual([]);
  });
});

test("reviews show the reply in the table and CSV, and nothing where there is none", async () => {
  returns({ locations: [{ place_id: PLACE, reviews: [{ review_id: "r1", reply: "Thank you" }, { review_id: "r2", reply: false }] }] });
  expect(json(await call(["gbp", "reviews", "--place-id", PLACE]))[1].reply).toBe(false);
  const r = await call(["gbp", "reviews", "--place-id", PLACE, "--format", "csv"]);
  expect(r.stdout.split("\r\n")[0]).toEndWith(",reply");
  expect(r.stdout).toContain("Thank you");
  expect(r.stdout).toEndWith("r2,,,,,\r\n");
});

test("only free text is cut in a table: every ID, key and link can be copied", async () => {
  const id = "AbFvOq".repeat(20);
  const long = "word ".repeat(40).trim();
  const window = { stdoutTty: true, columns: 80 };
  returns({ locations: [{ place_id: PLACE, reviews: [{ review_id: id, comment: long, reviewer: long, reply: long }] }] });
  const reviews = (await call(["gbp", "reviews", "--place-id", PLACE], window)).stdout;
  expect(id).toHaveLength(120);
  expect(reviews).toContain(`${id} `);
  expect(reviews.match(/word…|word …|wor?…|w?…/g)).toHaveLength(3);
  const lists: [string, object][] = [
    [`gbp posts --place-id ${PLACE}`, { posts: [{ post_id: id }] }],
    [`gbp media --place-id ${PLACE}`, { media: [{ media_id: id, google_url: `https://example.com/${id}` }] }],
    [`gbp links --place-id ${PLACE}`, { links: [{ link_id: id, uri: `https://example.com/${id}` }] }],
    ["locations list", { locations: [{ place_id: id, name: long, address: long }] }],
    ["campaigns list", { reports: [{ report_key: id, name: long }] }],
    ["reports list", { reports: [{ report_key: id, keyword: long }] }],
    ["guard list", { reports: [{ report_key: id, place_id: id }] }],
  ];
  for (const [line, data] of lists) {
    returns(data);
    const { stdout } = await call(line.split(" "), window);
    expect([line, stdout.includes(id)]).toEqual([line, true]);
    if (JSON.stringify(data).includes(`https://example.com/${id}`)) expect(stdout).toContain(`https://example.com/${id}`);
    if (JSON.stringify(data).includes(long)) expect(stdout).not.toContain(long);
  }
});

describe("unfinished reports", () => {
  const lines = [
    ...["competitor", "keyword", "location"].map((type) => `reports get ${KEY} --type ${type}`),
    `campaigns get ${KEY}`,
    `reviews-analysis get ${KEY}`,
  ];

  test.each(lines.flatMap((line) => [[line, "processing"], [line, "pending"]]))("%s marked %s exits 7", async (line, status) => {
    returns({ status, keyword: "pizza" });
    const r = await call(line.split(" "));
    expect(r.code).toBe(7);
    expect(json(r)).toEqual({ report_key: KEY, status });
    expect(r.stderr).toContain("still processing");
  });

  test.each(lines)("%s with another status prints the report", async (line) => {
    returns({ status: "active", keyword: "pizza" });
    const r = await call(line.split(" "));
    expect(r.code).toBe(0);
    expect(json(r).keyword).toBe("pizza");
  });
});
