import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";

// One tools/call may carry at most MAX_TOOL_INPUT_ELEMENTS array items and object
// keys, counted across the whole arguments object. The SDK enforces it before the
// arguments reach the tool's schema or its handler. These tests pin three things:
// a call over the cap is refused with nothing run, the largest calls a real
// account makes still go through, and the count is what we think it is.
// External I/O is replaced at the HTTP boundary: no test can reach the live API.
type Recorded = { url: string; fields: Record<string, string> };
const requests: Recorded[] = [];
mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { body?: unknown }) => {
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) fields[key] = String(value);
    }
    requests.push({ url: String(url), fields });
    const text = JSON.stringify({ success: true, data: {} });
    return { ok: true, status: 200, json: async () => JSON.parse(text), text: async () => text };
  },
}));
const { getServer, MAX_TOOL_INPUT_ELEMENTS } = await import("./server");
const { runWithRequestSource } = await import("./requestSource");

type Profile = "normal" | "chatgpt";
const active: Array<{ client: Client; server: ReturnType<typeof getServer> }> = [];
/** Approval dialogs shown to the user. The gated GBP handlers open one before they call the API. */
let dialogs = 0;

async function connect(profile: Profile = "normal", withApprovalDialog = false) {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: profile === "chatgpt" ? "chatgpt" : "claude", tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey: "test-only" }]])));
  const client = new Client({ name: "tool-input-limit-test", version: "1" },
    withApprovalDialog ? { capabilities: { elicitation: { form: {} } } } : {});
  if (withApprovalDialog) {
    client.setRequestHandler(ElicitRequestSchema, async (): Promise<ElicitResult> => {
      dialogs++;
      return { action: "accept", content: { confirm: true } };
    });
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
  dialogs = 0;
});

function textOf(result: any): string {
  return result.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
}

/** The SDK's rule: every array item and every object key counts one, at any depth. Strings and numbers add nothing. */
function countElements(value: unknown): number {
  if (value === null || typeof value !== "object") return 0;
  const children = Array.isArray(value) ? value : Object.values(value);
  return children.length + children.reduce((sum: number, child) => sum + countElements(child), 0);
}

const placeIdAt = (i: number) => `ChIJ${String(i).padStart(23, "0")}`;

/**
 * A valid createLocalFalconCampaign call: `locations` locations, each with every
 * per-location override set (six elements each: the array item and five keys),
 * plus `extraFields` optional top-level fields (0 to 5).
 */
function campaign(locations: number, extraFields = 0) {
  const ids = Array.from({ length: locations }, (_, i) => placeIdAt(i));
  const optional: Array<[string, unknown]> = [
    ["platforms", "native,gaio,chatgpt"],
    ["keywordType", "both"],
    ["aiAnalysis", true],
    ["emailSubject", "Weekly campaign report"],
    ["emailBody", "Your weekly campaign report is ready."],
  ];
  return {
    name: "All stores, weekly",
    measurement: "mi",
    gridSize: "7",
    radius: 5,
    frequency: "weekly",
    placeId: ids.join(","),
    keyword: "{category} in {city}, best {category}",
    startDate: "01/04/2027",
    startTime: "9:00 AM",
    locationSettings: ids.map((placeId, i) => ({
      placeId,
      gridSize: ["5", "7", "9", "13"][i % 4],
      radius: [1, 2.5, 5, 10][i % 4],
      measurement: i % 3 ? "mi" : "km",
      platforms: "native,gaio",
    })),
    ...Object.fromEntries(optional.slice(0, extraFields)),
  };
}

/** A valid campaign call with exactly `total` counted elements. */
function campaignOf(total: number) {
  const required = 10; // nine required fields and locationSettings itself
  const locations = Math.floor((total - required) / 6);
  const args = campaign(locations, total - required - locations * 6);
  expect(countElements(args)).toBe(total);
  return args;
}

const refusal = (tool: string) =>
  `Invalid arguments for tool ${tool}: arguments contain more than the maximum of ${MAX_TOOL_INPUT_ELEMENTS} elements`;

describe("tool input size cap", () => {
  test("the cap is a finite number the SDK accepts", () => {
    expect(Number.isInteger(MAX_TOOL_INPUT_ELEMENTS)).toBe(true);
    expect(MAX_TOOL_INPUT_ELEMENTS).toBeGreaterThanOrEqual(1);
  });

  for (const profile of ["normal", "chatgpt"] as Profile[]) {
    test(`${profile} profile: a call one element over the cap is refused and never reaches the API`, async () => {
      const client = await connect(profile);
      const result: any = await client.callTool({ name: "createLocalFalconCampaign", arguments: campaignOf(MAX_TOOL_INPUT_ELEMENTS + 1) });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(refusal("createLocalFalconCampaign"));
      expect(requests).toHaveLength(0);
    });

    test(`${profile} profile: a call with exactly the cap is accepted`, async () => {
      const client = await connect(profile);
      const result: any = await client.callTool({ name: "createLocalFalconCampaign", arguments: campaignOf(MAX_TOOL_INPUT_ELEMENTS) });
      expect(result.isError).toBeFalsy();
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toContain("/v2/campaigns/create");
    });
  }

  test("a refused call does not run the tool's handler: the approval dialog it opens first is never shown", async () => {
    // Setting attributes is approval-gated, so the handler's first act is a dialog.
    const client = await connect("normal", true);
    const attributes = Array.from({ length: MAX_TOOL_INPUT_ELEMENTS / 4 + 1 }, (_, i) => ({ name: `attributes/feature_${i}`, values: [true] }));
    const args = { action: "attributes", placeId: placeIdAt(1), attributes };
    expect(countElements(args)).toBeGreaterThan(MAX_TOOL_INPUT_ELEMENTS);
    const result: any = await client.callTool({ name: "updateLocalFalconGbpProfile", arguments: args });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(refusal("updateLocalFalconGbpProfile"));
    expect(dialogs).toBe(0);
    expect(requests).toHaveLength(0);
  });

  test("a flat list of tens of thousands of items is refused, though it fits in a 100 KB request", async () => {
    const client = await connect();
    const args = { action: "remove", placeId: placeIdAt(1), names: Array.from({ length: 33_000 }, () => "") };
    expect(JSON.stringify(args).length).toBeLessThan(100_000);
    const result: any = await client.callTool({ name: "manageLocalFalconGbpServices", arguments: args });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(refusal("manageLocalFalconGbpServices"));
    expect(requests).toHaveLength(0);
  });

  test("a list of invalid items is refused by the cap before the schema lists an error for each one", async () => {
    const client = await connect();
    const args = { ...campaign(0), locationSettings: Array.from({ length: 30_000 }, () => 0) };
    const result: any = await client.callTool({ name: "createLocalFalconCampaign", arguments: args });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(refusal("createLocalFalconCampaign"));
    expect(textOf(result).length).toBeLessThan(300);
    expect(requests).toHaveLength(0);
  });
});

describe("the largest legitimate calls stay under the cap", () => {
  test("a 500-location campaign with every location overridden (3,010 elements)", async () => {
    const client = await connect();
    const args = campaign(500);
    expect(countElements(args)).toBe(3010);
    const result: any = await client.callTool({ name: "createLocalFalconCampaign", arguments: args });
    expect(result.isError).toBeFalsy();
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain("/v2/campaigns/create");
    const sent = JSON.parse(requests[0].fields.location_settings);
    expect(Object.keys(sent)).toHaveLength(500);
    expect(sent[placeIdAt(499)]).toEqual({ grid_size: "13", radius: "10", measurement: "mi", platforms: "native,gaio" });
  });

  test("replacing a profile's services with 300 services, each with a description and a price (2,403 elements)", async () => {
    const client = await connect("normal", true);
    const services = Array.from({ length: 300 }, (_, i) => ({
      name: `Service ${i}`,
      service_type_id: `job_type_id:service_${i}`,
      description: "What the service covers, in a sentence or two.",
      price: { currencyCode: "USD", units: "120", nanos: 0 },
    }));
    const args = { action: "replace", placeId: placeIdAt(1), services };
    expect(countElements(args)).toBe(2403);
    const result: any = await client.callTool({ name: "manageLocalFalconGbpServices", arguments: args });
    expect(result.isError).toBeFalsy();
    expect(dialogs).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain("replace-services");
    expect(requests[0].fields["services[299][name]"]).toBe("Service 299");
  });

  test("setting 150 attributes with every value list filled in (1,953 elements)", async () => {
    const client = await connect("normal", true);
    const attributes = Array.from({ length: 150 }, (_, i) => ({
      name: `attributes/feature_${i}`,
      values: [true],
      set_values: ["a", "b", "c"],
      unset_values: ["d", "e"],
      uris: ["https://example.com/menu"],
    }));
    const args = { action: "attributes", placeId: placeIdAt(1), attributes };
    expect(countElements(args)).toBe(1953);
    const result: any = await client.callTool({ name: "updateLocalFalconGbpProfile", arguments: args });
    expect(result.isError).toBeFalsy();
    expect(dialogs).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain("update-attributes");
  });
});
