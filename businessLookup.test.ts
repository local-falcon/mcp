import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// getLocalFalconGoogleBusinessLocations calls the On-Demand-only /v1/places. Accounts
// without On-Demand get a 401 refusal, and only that refusal falls back to the 2-credit
// /v2/locations/search. External I/O is replaced at the HTTP boundary: no test can
// reach a paid API.
type Reply = { status: number; body: unknown };
type Recorded = { url: URL; fields: Record<string, string> };
const requests: Recorded[] = [];
const ON_DEMAND_REFUSAL: Reply = {
  status: 401,
  body: { code: 401, success: false, message: "You do not have permission to access Local Falcon On-Demand API endpoints.", parameters: {} },
};
const PLACES_OK: Reply = {
  status: 200,
  body: { code: 200, success: true, message: "", data: { places: [{ place_id: "ChIJ-places", name: "Joe's Coffee" }], next_token: "page-2" } },
};
const SEARCH_OK: Reply = {
  status: 200,
  body: { code: 200, success: true, message: "", parameters: { term: "Joe's Coffee" }, data: { count: 1, results: [{ place_id: "ChIJ-search", name: "Joe's Coffee" }] } },
};
let places: Reply = PLACES_OK;
let search: Reply = SEARCH_OK;
// When set, the search request never gets a reply: the fetch rejects with this instead.
let searchFailure: Error | undefined;

mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { body?: unknown }) => {
    const parsed = new URL(String(url));
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) fields[key] = String(value);
    }
    requests.push({ url: parsed, fields });
    if (searchFailure && parsed.pathname.startsWith("/v2/locations/search")) throw searchFailure;
    const reply = parsed.pathname.startsWith("/v1/places") ? places
      : parsed.pathname.startsWith("/v2/locations/search") ? search
      : { status: 404, body: { code: 404, success: false, message: "unexpected endpoint in test" } };
    const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => JSON.parse(text),
      text: async () => text,
    };
  },
}));
const { getServer } = await import("./server");
const { runWithRequestSource } = await import("./requestSource");

const active: Array<{ client: Client; server: ReturnType<typeof getServer> }> = [];

async function connect() {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: "claude", tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey: "test-only" }]])));
  const client = new Client({ name: "business-lookup-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  active.push({ client, server });
  return client;
}

afterEach(async () => {
  for (const { client, server } of active.splice(0)) {
    await client.close();
    await server.close();
  }
  requests.length = 0;
  places = PLACES_OK;
  search = SEARCH_OK;
  searchFailure = undefined;
});

async function lookup(args: Record<string, unknown>) {
  const client = await connect();
  const result: any = await client.callTool({ name: "getLocalFalconGoogleBusinessLocations", arguments: args });
  return { result, text: String(result.content?.[0]?.text ?? "") };
}

const paths = () => requests.map((r) => r.url.pathname);

describe("getLocalFalconGoogleBusinessLocations with On-Demand access", () => {
  test("returns /v1/places unchanged, with the same params, and never calls the search", async () => {
    const { result, text } = await lookup({ query: "Joe's Coffee", near: "Austin, TX", nextToken: "tok", fieldmask: "places.*.name" });
    expect(result.isError).toBeFalsy();
    expect(paths()).toEqual(["/v1/places"]);
    const params = requests[0].url.searchParams;
    expect(params.get("query")).toBe("Joe's Coffee");
    expect(params.get("near")).toBe("Austin, TX");
    expect(params.get("next_token")).toBe("tok");
    expect(params.get("fieldmask")).toBe("places.*.name");
    expect(JSON.parse(text)).toEqual(PLACES_OK.body as any);
  });
});

describe("getLocalFalconGoogleBusinessLocations without On-Demand access", () => {
  test("the On-Demand 401 falls back to the standard Google search and says so", async () => {
    places = ON_DEMAND_REFUSAL;
    const { result, text } = await lookup({ query: "Joe's Coffee", near: "Austin, TX" });
    expect(result.isError).toBeFalsy();
    expect(paths()).toEqual(["/v1/places", "/v2/locations/search"]);
    expect(requests[1].fields.term).toBe("Joe's Coffee");
    expect(requests[1].fields.platform).toBe("google");
    expect(requests[1].fields.proximity).toBe("Austin, TX");

    const body = JSON.parse(text);
    expect(body.fallback).toBe("standard_location_search");
    expect(body.note).toBe("This account doesn't have On-Demand API access, so this used the standard business search, which costs 2 Local Falcon credits.");
    // The search result is kept intact alongside the two added fields.
    const { fallback: _f, note: _n, ...rest } = body;
    expect(rest).toEqual(SEARCH_OK.body as any);
  });

  test("without `near` no proximity is sent", async () => {
    places = ON_DEMAND_REFUSAL;
    await lookup({ query: "Joe's Coffee" });
    expect(requests[1].fields.proximity).toBeUndefined();
  });

  test("nextToken and fieldmask are not forwarded to the search; a passed nextToken is noted", async () => {
    places = ON_DEMAND_REFUSAL;
    const { text } = await lookup({ query: "Joe's Coffee", nextToken: "tok", fieldmask: "places.*.name" });
    expect(Object.keys(requests[1].fields).sort()).toEqual(["platform", "request_source", "term"]);
    expect(JSON.parse(text).note).toContain("The nextToken was ignored");
  });

  test("a failing fallback search surfaces its own error", async () => {
    places = ON_DEMAND_REFUSAL;
    search = { status: 400, body: { code: 400, success: false, message: "Not enough credits to run this search." } };
    const { result, text } = await lookup({ query: "Joe's Coffee" });
    expect(result.isError).toBe(true);
    expect(text).toContain("Not enough credits to run this search.");
    expect(paths()).toEqual(["/v1/places", "/v2/locations/search"]);
  });
});

describe("other /v1/places errors behave as before (no fallback)", () => {
  const cases: Array<[string, Reply, string]> = [
    ["a 401 with a different message (bad API key)", { status: 401, body: { code: 401, success: false, message: "Invalid API key." } }, "Authentication failed. Check your API key. (Server: Invalid API key.)"],
    ["a 400", { status: 400, body: { code: 400, success: false, message: "You must specify a search term / query." } }, "Invalid request (400). (Server: You must specify a search term / query.)"],
    // Plain-text 5xx: the same propagation path without withRetry's 7 s of backoff.
    ["a 500", { status: 500, body: "Internal Server Error" }, "Local Falcon API error (status 500): Internal Server Error"],
    ["a 403 mentioning On-Demand", { status: 403, body: { code: 403, success: false, message: "On-Demand is not available." } }, "Access denied."],
  ];
  for (const [name, reply, message] of cases) {
    test(`${name} propagates unchanged and does not call the search`, async () => {
      places = reply;
      const { result, text } = await lookup({ query: "Joe's Coffee" });
      expect(result.isError).toBe(true);
      expect(text).toContain(message);
      expect(paths()).toEqual(["/v1/places"]);
    });
  }
});

// The API's text search counts every match in data.true_count but lists (and counts
// in data.count) only the ones not already saved in the account. Without a note, an
// empty or short list reads as "not found" and invites another 2-credit search.
describe("business search says when matches were left out because they are already saved", () => {
  const savedNote = (n: number) =>
    `${n} matching result(s) were left out because they are already saved in this account. Use listAllLocalFalconLocations to find them. Searching again costs another 2 credits.`;
  const reply = (data: Record<string, unknown>): Reply => ({
    status: 200,
    body: { code: 200, code_desc: false, success: true, message: "", parameters: { term: "Joe's Coffee" }, data },
  });
  async function searchTool() {
    const client = await connect();
    const result: any = await client.callTool({ name: "searchForLocalFalconBusinessLocation", arguments: { term: "Joe's Coffee", platform: "google" } });
    return { result, text: String(result.content?.[0]?.text ?? "") };
  }

  test("count 0 of true_count 2: the note and already_saved_matches are added, the reply is otherwise intact", async () => {
    search = reply({ count: 0, true_count: 2, results: [] });
    const { result, text } = await searchTool();
    expect(result.isError).toBeFalsy();
    const { already_saved_matches, note, ...rest } = JSON.parse(text);
    expect(already_saved_matches).toBe(2);
    expect(note).toBe(savedNote(2));
    expect(rest).toEqual(search.body as any);
    expect(paths()).toEqual(["/v2/locations/search"]);
  });

  test("some listed, one left out", async () => {
    search = reply({ count: 2, true_count: 3, results: [{ place_id: "a" }, { place_id: "b" }] });
    const body = JSON.parse((await searchTool()).text);
    expect(body.already_saved_matches).toBe(1);
    expect(body.note).toBe(savedNote(1));
    expect(body.data.results).toHaveLength(2);
  });

  const unchanged: Array<[string, Record<string, unknown>]> = [
    ["equal counts", { count: 3, true_count: 3, results: [{ place_id: "a" }, { place_id: "b" }, { place_id: "c" }] }],
    ["nothing found at all", { count: 0, true_count: 0, results: [] }],
    ["no true_count field", { count: 0, results: [] }],
    ["no count field", { true_count: 2, results: [] }],
    ["true_count below count (never a negative number)", { count: 5, true_count: 2, results: [] }],
    ["counts that are not numbers", { count: "0", true_count: "2", results: [] }],
    ["a null true_count", { count: 0, true_count: null, results: [] }],
  ];
  for (const [name, data] of unchanged) {
    test(`${name}: the reply is passed through unchanged`, async () => {
      search = reply(data);
      const { result, text } = await searchTool();
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(text)).toEqual(search.body as any);
      expect(text).not.toContain("already_saved_matches");
      expect(text).not.toContain("note");
    });
  }

  test("a reply with no data object is passed through unchanged", async () => {
    search = { status: 200, body: { code: 200, success: true, message: "" } };
    expect(JSON.parse((await searchTool()).text)).toEqual(search.body as any);
  });

  test("On-Demand fallback: the fallback note stays first, then the saved-match note", async () => {
    places = ON_DEMAND_REFUSAL;
    search = reply({ count: 0, true_count: 1, results: [] });
    const { result, text } = await lookup({ query: "Joe's Coffee" });
    expect(result.isError).toBeFalsy();
    const body = JSON.parse(text);
    expect(body.fallback).toBe("standard_location_search");
    expect(body.already_saved_matches).toBe(1);
    expect(body.note).toBe(`This account doesn't have On-Demand API access, so this used the standard business search, which costs 2 Local Falcon credits. ${savedNote(1)}`);
    const { fallback: _f, note: _n, already_saved_matches: _a, ...rest } = body;
    expect(rest).toEqual(search.body as any);
  });
});

// The API says what a search used (data.credits_used) and, when it was one of the
// account's free searches, how many are left (data.free_searches_left).
describe("the search notes say what the search really used", () => {
  const SAVED = "1 matching result(s) were left out because they are already saved in this account. Use listAllLocalFalconLocations to find them.";
  const FALLBACK = "This account doesn't have On-Demand API access, so this used the standard business search, which";
  const cases: Array<[string, Record<string, unknown>, string, string]> = [
    ["a free search with some left", { credits_used: 0, free_searches_left: 3 },
      "was one of this account's free searches and used no credits (3 left).", "Searching again uses another free search (3 left)."],
    ["the last free search", { credits_used: 0, free_searches_left: 0 },
      "was one of this account's free searches and used no credits (0 left).", "Searching again costs 2 credits: no free searches are left."],
    ["a paid search", { credits_used: 2 },
      "costs 2 Local Falcon credits.", "Searching again costs another 2 credits."],
    ["a paid search at another price", { credits_used: 3 },
      "costs 3 Local Falcon credits.", "Searching again costs another 3 credits."],
    // Today's wording whenever the fields are missing or make no sense.
    ["no credit fields", {}, "costs 2 Local Falcon credits.", "Searching again costs another 2 credits."],
    ["no credits used, but no count of free searches", { credits_used: 0 }, "costs 2 Local Falcon credits.", "Searching again costs another 2 credits."],
    ["a count of free searches alone", { free_searches_left: 3 }, "costs 2 Local Falcon credits.", "Searching again costs another 2 credits."],
    ["fields that are not usable numbers", { credits_used: "0", free_searches_left: -1 }, "costs 2 Local Falcon credits.", "Searching again costs another 2 credits."],
  ];
  for (const [name, credits, cost, again] of cases) {
    test(name, async () => {
      places = ON_DEMAND_REFUSAL;
      search = { status: 200, body: { code: 200, success: true, message: "", data: { count: 0, true_count: 1, results: [], ...credits } } };
      const fallback = JSON.parse((await lookup({ query: "Joe's Coffee" })).text);
      expect(fallback.note).toBe(`${FALLBACK} ${cost} ${SAVED} ${again}`);
      expect(fallback.data).toEqual((search.body as any).data);

      const client = await connect();
      const direct: any = await client.callTool({ name: "searchForLocalFalconBusinessLocation", arguments: { term: "Joe's Coffee", platform: "google" } });
      expect(JSON.parse(direct.content[0].text).note).toBe(`${SAVED} ${again}`);
    });
  }
});

// The search costs 2 credits each time it is submitted. A connection that drops
// after the request has left can still have been charged, so the search is sent
// once and the failure is reported, never sent again by the retry loop.
describe("a business search that fails on the network is submitted exactly once", () => {
  // What node-fetch rejects with when the connection drops. The retry loop treats
  // any error whose message contains "network" as worth another attempt.
  const dropped = () => Object.assign(
    new Error("request to https://api.localfalcon.com/v2/locations/search failed, reason: Client network socket disconnected before secure TLS connection was established"),
    { name: "FetchError", type: "system", code: "ECONNRESET" },
  );

  // The long timeouts only matter if the retry comes back: its backoff takes 7 s,
  // and the test should then fail on the request count rather than on the clock.
  test("the network error surfaces as an error and the search is not retried", async () => {
    searchFailure = dropped();
    const client = await connect();
    const result: any = await client.callTool({ name: "searchForLocalFalconBusinessLocation", arguments: { term: "Joe's Coffee", platform: "google" } });
    expect(result.isError).toBe(true);
    expect(String(result.content?.[0]?.text)).toContain("Client network socket disconnected");
    expect(paths()).toEqual(["/v2/locations/search"]);
  }, 20_000);

  test("the same through the On-Demand fallback", async () => {
    places = ON_DEMAND_REFUSAL;
    searchFailure = dropped();
    const { result, text } = await lookup({ query: "Joe's Coffee" });
    expect(result.isError).toBe(true);
    expect(text).toContain("Client network socket disconnected");
    expect(paths()).toEqual(["/v1/places", "/v2/locations/search"]);
  }, 20_000);

  test("a search that succeeds is unchanged and sent once", async () => {
    const client = await connect();
    const result: any = await client.callTool({ name: "searchForLocalFalconBusinessLocation", arguments: { term: "Joe's Coffee", platform: "google", proximity: "Austin, TX" } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(String(result.content?.[0]?.text))).toEqual(SEARCH_OK.body as any);
    expect(paths()).toEqual(["/v2/locations/search"]);
    expect(requests[0].fields).toMatchObject({ term: "Joe's Coffee", platform: "google", proximity: "Austin, TX" });
  });
});

// A search whose request times out may already have been charged, so it is not
// sent again either.
describe("a business search that times out is submitted exactly once", () => {
  test("the timeout surfaces as an error and the search is not retried", async () => {
    // What node-fetch rejects with when fetchWithTimeout's 30 s timer aborts the request.
    searchFailure = Object.assign(new Error("The user aborted a request."), { name: "AbortError" });
    const client = await connect();
    const result: any = await client.callTool({ name: "searchForLocalFalconBusinessLocation", arguments: { term: "Joe's Coffee", platform: "google" } });
    expect(result.isError).toBe(true);
    expect(String(result.content?.[0]?.text)).toBe("Request timed out after 30000ms");
    expect(paths()).toEqual(["/v2/locations/search"]);
  });

  test("the same through the On-Demand fallback", async () => {
    places = ON_DEMAND_REFUSAL;
    searchFailure = Object.assign(new Error("The user aborted a request."), { name: "AbortError" });
    const { result, text } = await lookup({ query: "Joe's Coffee" });
    expect(result.isError).toBe(true);
    expect(text).toBe("Request timed out after 30000ms");
    expect(paths()).toEqual(["/v1/places", "/v2/locations/search"]);
  });
});

// A reply that isn't JSON (a proxy's HTML error page, a truncated body) used to
// surface as "Failed to parse JSON…", which named no status and read like a bug in
// the request. The message now carries the HTTP status when there was an HTTP error,
// and never claims one when the status was fine.
describe("unreadable replies keep their status", () => {
  const HTML = "<html><body><h1>502 Bad Gateway</h1></body></html>";
  async function searchTool() {
    const client = await connect();
    const result: any = await client.callTool({ name: "searchForLocalFalconBusinessLocation", arguments: { term: "Joe's Coffee", platform: "google" } });
    return { result, text: String(result.content?.[0]?.text ?? "") };
  }

  test("an HTML body with HTTP 502 is a temporary problem, naming 502", async () => {
    search = { status: 502, body: HTML };
    const { result, text } = await searchTool();
    expect(result.isError).toBe(true);
    expect(text).toBe("Local Falcon had a temporary problem (HTTP 502). Try again shortly.");
    // Not retried: this search may already have been charged.
    expect(paths()).toEqual(["/v2/locations/search"]);
  });

  test("a non-JSON body with HTTP 404 is unreadable, not a temporary problem", async () => {
    search = { status: 404, body: "Not Found" };
    const { result, text } = await searchTool();
    expect(result.isError).toBe(true);
    expect(text).toBe("Local Falcon returned a reply that could not be read (HTTP 404).");
    expect(text).not.toContain("temporary problem");
    expect(paths()).toEqual(["/v2/locations/search"]);
  });

  test("a non-JSON body with HTTP 200 claims no HTTP error", async () => {
    search = { status: 200, body: HTML };
    const { result, text } = await searchTool();
    expect(result.isError).toBe(true);
    expect(text).toBe("Local Falcon returned a reply that could not be read. Try again shortly.");
    expect(text).not.toContain("HTTP");
    expect(paths()).toEqual(["/v2/locations/search"]);
  });

  test("a non-JSON 200 from a retried read endpoint is still submitted once", async () => {
    places = { status: 200, body: "<html>maintenance</html>" };
    const { result, text } = await lookup({ query: "Joe's Coffee" });
    expect(result.isError).toBe(true);
    expect(text).toBe("Local Falcon returned a reply that could not be read. Try again shortly.");
    expect(paths()).toEqual(["/v1/places"]);
  });
});
