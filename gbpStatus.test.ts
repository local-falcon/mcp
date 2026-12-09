import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";

// A Business Profile call on a place the connected Google account doesn't cover is
// refused by LF.api with HTTP 400, code_desc GBP_NOT_LINKED and a gbp_link_status
// saying why. Every refusal must stay an error: the six write tools return whatever
// the request gives them after the approval gate has passed, so a non-error reply
// would make a refused edit look done. External I/O is replaced at the HTTP
// boundary: no test can reach the live API.
type Recorded = { url: string; fields: Record<string, string> };
const requests: Recorded[] = [];
let responseBody: unknown = { success: true };
let responseStatus = 200;
mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { body?: unknown }) => {
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) fields[key] = String(value);
    }
    requests.push({ url: String(url), fields });
    const text = JSON.stringify(responseBody);
    return {
      ok: responseStatus >= 200 && responseStatus < 300,
      status: responseStatus,
      json: async () => JSON.parse(text),
      text: async () => text,
    };
  },
}));
const { getServer } = await import("./server");
const { runWithRequestSource } = await import("./requestSource");

type ElicitHandler = (params: any) => ElicitResult | Promise<ElicitResult>;
const active: Array<{ client: Client; server: ReturnType<typeof getServer> }> = [];

async function connect(elicitation?: ElicitHandler) {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: "claude", tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey: "test-only" }]])));
  const client = new Client({ name: "gbp-status-test", version: "1" },
    elicitation ? { capabilities: { elicitation: { form: {} } } } : {});
  if (elicitation) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => elicitation(request.params));
  }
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
  responseBody = { success: true };
  responseStatus = 200;
});

function textOf(result: any): string {
  return result.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
}

const PLACE = "ChIJ-test-place";
const EXPECTED = "This is expected, not a fault: only the live Google profile tools need a business the connected Google account manages. Scans, reports and review analysis work for any business.";
const MESSAGES: Record<string, string> = {
  not_managed: "This business isn't one of the Google Business Profiles that this user's connected Google account manages, so its live profile can't be read or edited from Local Falcon.",
  no_google: "This business isn't linked to a Google account in Local Falcon.",
  importing: "Local Falcon is importing the Google Business Profiles from this user's connected Google account right now. Wait a minute, then try again.",
  reauth: "Local Falcon's access to this user's Google account has expired or was removed.",
  no_permission: "The box giving Local Falcon access to their Google Business Profiles was left unticked.",
  unknown: "This business isn't linked to a Google account in Local Falcon.",
  invalid_place_id: "That is not a valid Google Place ID.",
};

function notLinked(status?: string) {
  responseStatus = 400;
  responseBody = {
    code: 400, code_desc: "GBP_NOT_LINKED", success: false,
    ...(status ? { gbp_link_status: status } : {}),
    message: MESSAGES[status ?? "unknown"], parameters: {}, data: [],
  };
  return MESSAGES[status ?? "unknown"];
}

const CREATE_POST = { action: "create", placeId: PLACE, summary: "Open late on Fridays" };
const DELETE_POST = { action: "delete", placeId: PLACE, postId: "post-1" };

describe("a not-linked Business Profile read stays an error with LF.api's own message", () => {
  for (const status of ["not_managed", "no_google", "importing"]) {
    test(`${status}: the server message, then that this is expected`, async () => {
      const message = notLinked(status);
      const client = await connect();
      const result: any = await client.callTool({ name: "getLocalFalconGbpProfile", arguments: { placeId: PLACE } });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(`${message} ${EXPECTED}`);
      expect(textOf(result)).not.toContain("Invalid request");
      expect(textOf(result)).not.toContain("(Server:");
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toContain("/gbp/location/");
    });
  }

  // These need the user to do something (or are a wrong ID), so they are not "expected".
  for (const status of ["reauth", "no_permission", "unknown", "invalid_place_id", undefined]) {
    test(`${status ?? "no gbp_link_status"}: the server message exactly, nothing appended`, async () => {
      const message = notLinked(status);
      const client = await connect();
      const result: any = await client.callTool({ name: "getLocalFalconGbpProfile", arguments: { placeId: PLACE } });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(message);
      expect(requests).toHaveLength(1);
    });
  }

  test("any other Business Profile 400 keeps the existing wording", async () => {
    responseStatus = 400;
    responseBody = { code: 400, code_desc: "INVALID_ARGUMENT", success: false, gbp_link_status: "not_managed", message: "Bad metric." };
    const client = await connect();
    const result: any = await client.callTool({ name: "getLocalFalconGbpProfile", arguments: { placeId: PLACE } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Invalid request (400). (Server: Bad metric.)");
  });
});

describe("a refused Business Profile write never looks done", () => {
  test("an ungated write (create post) against a not-linked place is an error", async () => {
    const message = notLinked("not_managed");
    let prompted = 0;
    const client = await connect(() => { prompted++; return { action: "accept", content: { confirm: true } }; });
    const result: any = await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: CREATE_POST });
    expect(prompted).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain("/gbp/create-post/");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`${message} ${EXPECTED}`);
    expect(textOf(result)).not.toContain("Invalid request (400)");
    expect(textOf(result)).not.toContain('"success"');
  });

  test("a gated write approved in the dialog, then refused by the API, is an error", async () => {
    const message = notLinked("not_managed");
    let prompted = 0;
    const client = await connect(() => { prompted++; return { action: "accept", content: { confirm: true } }; });
    const result: any = await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: DELETE_POST });
    expect(prompted).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain("/gbp/delete-post/");
    expect(requests[0].fields.confirm).toBe("DELETE_POST");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`${message} ${EXPECTED}`);
    expect(textOf(result)).not.toContain("Invalid request (400)");
  });

  test("a gated write approved with a confirmationToken, then refused by the API, is an error", async () => {
    const message = notLinked("not_managed");
    const client = await connect();
    const first: any = await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: DELETE_POST });
    const preview = JSON.parse(textOf(first));
    expect(preview.confirmation_required).toBe(true);
    expect(requests).toHaveLength(0);
    const second: any = await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: { ...DELETE_POST, confirmationToken: preview.confirmationToken } });
    expect(requests).toHaveLength(1);
    expect(requests[0].fields.confirm).toBe("DELETE_POST");
    expect(second.isError).toBe(true);
    expect(textOf(second)).toBe(`${message} ${EXPECTED}`);
    expect(textOf(second)).not.toContain("Invalid request (400)");
  });

  test("a refused write that needs a reconnect is an error with the server message alone", async () => {
    const message = notLinked("reauth");
    const client = await connect();
    const result: any = await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: CREATE_POST });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(message);
  });
});

// LF.api sends LF.internal's reason as code_desc with HTTP 400. Only where its
// message already tells the user what to do is it shown alone; the rest keep the
// "Invalid request (400). (Server: ...)" wording.
describe("other Business Profile refusal codes", () => {
  // LF.api src/functions/gbp.php gbp_friendly_message(), for "requires reauthorization".
  const RECONNECT = "The Google account linked to this business needs to be reconnected before its live Google profile can be read or edited: reconnect it under Account > Connected Accounts (https://app.localfalcon.com/account/connected-accounts). Ranking scans and reports for this business keep working without it.";
  const refuse = (codeDesc: string, message: string) => {
    responseStatus = 400;
    responseBody = { code: 400, code_desc: codeDesc, success: false, message, parameters: { place_id: PLACE }, data: [] };
  };

  test("GBP_REAUTH_REQUIRED with LF.api's reconnect guidance: that guidance alone", async () => {
    refuse("GBP_REAUTH_REQUIRED", RECONNECT);
    const client = await connect();
    const result: any = await client.callTool({ name: "getLocalFalconGbpProfile", arguments: { placeId: PLACE } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(RECONNECT);
    expect(textOf(result)).not.toContain("Invalid request");
    expect(requests).toHaveLength(1);
  });

  test("a refused write that needs a reconnect is still an error", async () => {
    refuse("GBP_REAUTH_REQUIRED", RECONNECT);
    const client = await connect();
    const result: any = await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: CREATE_POST });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(RECONNECT);
  });

  // The same code also carries Google's own text when Google answers UNAUTHENTICATED.
  const unchanged: Array<[string, string]> = [
    ["GBP_REAUTH_REQUIRED", "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential."],
    ["GBP_PERMISSION_DENIED", "The caller does not have permission"],
    ["GBP_INVALID_REQUEST", "Post summaries are limited to 1500 characters."],
    ["GBP_REQUEST_FAILED", "The request to Google could not be completed."],
    ["GBP_NOT_FOUND", "Requested entity was not found."],
  ];
  for (const [codeDesc, message] of unchanged) {
    test(`${codeDesc} with "${message.slice(0, 40)}": today's wording`, async () => {
      refuse(codeDesc, message);
      const client = await connect();
      const result: any = await client.callTool({ name: "getLocalFalconGbpProfile", arguments: { placeId: PLACE } });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(`Invalid request (400). (Server: ${message})`);
    });
  }
});
