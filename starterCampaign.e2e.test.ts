import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// End to end through the real viewLocalFalconAccountInformation tool, with
// the Local Falcon API faked at the HTTP boundary (same pattern as
// chatgptProfile.test.ts). No test can reach a real API.
let account: any = {};
let reports: any = {};
const urls: string[] = [];
mock.module("node-fetch", () => ({
  default: async (url: unknown) => {
    urls.push(String(url));
    const body = String(url).includes("/reports") ? reports : account;
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  },
}));
const { getServer } = await import("./server");
const { runWithRequestSource } = await import("./requestSource");
const { resetStarterCache } = await import("./starterCampaign");
const open: Array<{ client: Client; server: any }> = [];

async function connect(profile: "chatgpt" | "claude") {
  const server = runWithRequestSource({ value: profile, tier: 4 }, () =>
    getServer(new Map([[undefined as any, { apiKey: `fixture-${profile}-${urls.length}` }]]))
  );
  const client = new Client({ name: "arbitrary-client-name", version: "1" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  await client.connect(c);
  open.push({ client, server });
  return client;
}

afterEach(async () => {
  for (const { client, server } of open.splice(0)) {
    await client.close();
    await server.close();
  }
  urls.length = 0;
  resetStarterCache();
});

const nowS = Math.floor(Date.now() / 1000);
const free = {
  success: true,
  data: { email: "new@example.com", date_registered: nowS - 600, package: [], credits: { credit_package_total: 0, credit_package_remaining: 0, total_usable_credits: 174 } },
};
const payload = (r: any) => JSON.parse(r.content[0].text);

describe("viewLocalFalconAccountInformation getting_started", () => {
  test("Claude, new free account, no scans: suggestion with credit facts", async () => {
    account = free;
    reports = { success: true, data: { total: 0, count: 0, reports: [] } };
    const client = await connect("claude");
    const result = payload(await client.callTool({ name: "viewLocalFalconAccountInformation", arguments: {} }));
    expect(result.data.email).toBe("new@example.com");
    expect(result.getting_started.credits).toContain("174 credits");
    expect(result.getting_started.use_only_if).toContain("no request in progress");
  });

  test("ChatGPT, new free account: neutral copy with the pricing link", async () => {
    account = free;
    reports = { success: true, data: { total: 0, count: 0, reports: [] } };
    const client = await connect("chatgpt");
    const result = payload(await client.callTool({ name: "viewLocalFalconAccountInformation", arguments: {} }));
    expect(result.getting_started.credits).toContain("https://www.localfalcon.com/pricing");
    expect(result.getting_started.credits).not.toMatch(/purchase|buy|upgrade|recharge/i);
  });

  test("account that already scanned: unchanged response", async () => {
    account = free;
    reports = { success: true, data: { total: 3, count: 1, reports: [{ id: "a" }] } };
    const client = await connect("claude");
    const result = payload(await client.callTool({ name: "viewLocalFalconAccountInformation", arguments: {} }));
    expect(result.getting_started).toBeUndefined();
    expect(result.data.email).toBe("new@example.com");
  });
});
