import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// Two failures that used to hide their reason:
//   - saveLocalFalconBusinessLocationToAccount caught every error and answered
//     "Failed to save business location. Please try again." without an error flag.
//   - getLocalFalconGuardReport on a place Falcon Guard doesn't monitor answered with
//     the 404 text written for report keys.
// External I/O is replaced at the HTTP boundary: no test can reach the live API.
type Reply = { status: number; body: unknown };
type Recorded = { url: URL; fields: Record<string, string> };
const requests: Recorded[] = [];
let reply: Reply = { status: 200, body: { success: true } };

mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { body?: unknown }) => {
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) fields[key] = String(value);
    }
    requests.push({ url: new URL(String(url)), fields });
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

async function connect(profile: "normal" | "chatgpt" = "normal") {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: profile === "chatgpt" ? "chatgpt" : "claude", tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey: "test-only" }]])));
  const client = new Client({ name: "location-save-test", version: "1" });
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
  reply = { status: 200, body: { success: true } };
});

function textOf(result: any): string {
  return result.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
}
const paths = () => requests.map((r) => r.url.pathname);

const OLD_SAVE_COPY = "Failed to save business location. Please try again.";
const APPLE_COPY = "Apple locations need a name, latitude and longitude. Pass name, lat and lng from the search result.";
const GUARD_COPY = "This location isn't being monitored by Falcon Guard, or the Place ID is wrong. Use listLocalFalconGuardReports to see monitored locations, or addLocationsToFalconGuard to add it.";

async function save(args: Record<string, unknown>, profile: "normal" | "chatgpt" = "normal") {
  const client = await connect(profile);
  const result: any = await client.callTool({ name: "saveLocalFalconBusinessLocationToAccount", arguments: args });
  return { result, text: textOf(result) };
}

describe("saveLocalFalconBusinessLocationToAccount gives the real reason", () => {
  for (const code of ["MISSING_NAME", "MISSING_LAT", "MISSING_LNG"]) {
    test(`a 403 with error ${code} says what an Apple location needs`, async () => {
      // The API answers every one of these with a generic permission message.
      reply = { status: 403, body: { code: 403, code_desc: false, success: false, message: "You do not have permission to access this resource.", error: code, parameters: {}, data: [] } };
      const { result, text } = await save({ platform: "apple", placeId: "I-apple-fixture" });
      expect(result.isError).toBe(true);
      expect(text).toBe(APPLE_COPY);
      expect(paths()).toEqual(["/v2/locations/add"]);
      expect(requests[0].fields.platform).toBe("apple");
      expect(requests[0].fields.place_id).toBe("I-apple-fixture");
    });
  }

  test("a 403 without one of those codes keeps the existing wording", async () => {
    reply = { status: 403, body: { code: 403, success: false, message: "You do not have permission to access this resource." } };
    const { result, text } = await save({ platform: "google", placeId: "ChIJ-fixture" });
    expect(result.isError).toBe(true);
    expect(text).toBe("Access denied. This resource belongs to a different account, or the API key / OAuth token lacks permission. Verify the API key and scope. (Server: You do not have permission to access this resource.)");
  });

  test("a 500 is an error with its own message, not the old generic sentence, and is sent once", async () => {
    reply = { status: 500, body: { code: 500, success: false, message: "Database unavailable." } };
    const { result, text } = await save({ platform: "google", placeId: "ChIJ-fixture" });
    expect(result.isError).toBe(true);
    expect(text).toBe("Local Falcon API error: 500 (Server: Database unavailable.)");
    expect(text).not.toContain(OLD_SAVE_COPY);
    expect(paths()).toEqual(["/v2/locations/add"]);
  });

  test("a 400 is an error with the server's message", async () => {
    reply = { status: 400, body: { code: 400, success: false, message: "You must enter a Place ID." } };
    const { result, text } = await save({ platform: "google", placeId: "ChIJ-fixture" });
    expect(result.isError).toBe(true);
    expect(text).toBe("Invalid request (400). (Server: You must enter a Place ID.)");
  });

  const passThrough: Array<[string, unknown]> = [
    ["a saved location", { code: 200, code_desc: false, success: true, message: "Your location has been successfully added", parameters: { place_id: "ChIJ-fixture" }, data: [] }],
    ["'may already exist or cannot be found'", { code: 200, code_desc: false, success: true, message: "Business Location may already exist in your account or cannot be found.", parameters: { place_id: "ChIJ-fixture" }, data: [] }],
  ];
  for (const [name, body] of passThrough) {
    test(`today's 200 reply for ${name} passes through unchanged`, async () => {
      reply = { status: 200, body };
      const { result, text } = await save({ platform: "google", placeId: "ChIJ-fixture" });
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(text)).toEqual(body as any);
      expect(paths()).toEqual(["/v2/locations/add"]);
    });
  }
});

// With the catch gone, the ChatGPT profile's own failure policy answers.
describe("ChatGPT profile: a failed save is an error with a neutral text", () => {
  // The API words a missing Apple field as a permission problem, so this used to
  // answer "not authorized". Only the raw `error` field says what is missing.
  for (const code of ["MISSING_NAME", "MISSING_LAT", "MISSING_LNG"]) {
    test(`403 ${code} says what an Apple location needs`, async () => {
      reply = { status: 403, body: { code: 403, code_desc: false, success: false, message: "You do not have permission to access this resource.", error: code, parameters: { platform: "apple" }, data: [] } };
      const { result, text } = await save({ platform: "apple", placeId: "I-apple-fixture" }, "chatgpt");
      expect(result.isError).toBe(true);
      expect(text).toBe(APPLE_COPY);
      expect(text).not.toMatch(/plan|pricing|upgrade|purchase/i);
      expect(text).not.toContain(OLD_SAVE_COPY);
    });
  }

  test("a 403 without one of those codes keeps the not-authorized text", async () => {
    reply = { status: 403, body: { code: 403, success: false, message: "You do not have permission to access this resource." } };
    const { result, text } = await save({ platform: "google", placeId: "ChIJ-fixture" }, "chatgpt");
    expect(result.isError).toBe(true);
    expect(text).toBe("This Local Falcon account is not authorized to access the requested resource. Check the connected account and its permissions.");
  });

  test("500", async () => {
    reply = { status: 500, body: { code: 500, success: false, message: "Database unavailable." } };
    const { result, text } = await save({ platform: "google", placeId: "ChIJ-fixture" }, "chatgpt");
    expect(result.isError).toBe(true);
    expect(text).toBe("Local Falcon could not complete this request. Check the requested parameters and account access.");
    expect(text).not.toContain(OLD_SAVE_COPY);
  });

  test("a 200 reply still passes through", async () => {
    const body = { code: 200, success: true, message: "Your location has been successfully added", data: [] };
    reply = { status: 200, body };
    const { result, text } = await save({ platform: "google", placeId: "ChIJ-fixture" }, "chatgpt");
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(text)).toEqual(body);
  });
});

describe("getLocalFalconGuardReport on a place Falcon Guard doesn't monitor", () => {
  const NOT_MONITORED: Reply = { status: 404, body: { code: 404, code_desc: false, success: false, message: "The location you requested is not available or you do not have permission to view it.", parameters: {}, data: [] } };

  test("a 404 says so and names the tools that help", async () => {
    reply = NOT_MONITORED;
    const client = await connect();
    const result: any = await client.callTool({ name: "getLocalFalconGuardReport", arguments: { placeId: "ChIJ-fixture" } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(GUARD_COPY);
    expect(textOf(result)).not.toContain("reportKey");
    expect(paths()).toEqual(["/v1/guard/ChIJ-fixture"]);
  });

  test("any other failure keeps the existing wording", async () => {
    reply = { status: 400, body: { code: 400, success: false, message: "Your date range is invalid. End date cannot be prior to start date." } };
    const client = await connect();
    const result: any = await client.callTool({ name: "getLocalFalconGuardReport", arguments: { placeId: "ChIJ-fixture" } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Invalid request (400). (Server: Your date range is invalid. End date cannot be prior to start date.)");
  });

  test("ChatGPT profile keeps its neutral 404 text", async () => {
    reply = NOT_MONITORED;
    const client = await connect("chatgpt");
    const result: any = await client.callTool({ name: "getLocalFalconGuardReport", arguments: { placeId: "ChIJ-fixture" } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("The requested Local Falcon resource is unavailable or is not accessible to this account.");
  });
});
