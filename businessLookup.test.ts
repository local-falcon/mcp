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

mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { body?: unknown }) => {
    const parsed = new URL(String(url));
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) fields[key] = String(value);
    }
    requests.push({ url: parsed, fields });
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
