import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// A Business Profile call that ADDS something (a post, a photo, a link, services)
// must be sent once. If the connection drops after Google has the request, a retry
// would publish the same item twice. Reads keep the shared retry. External I/O is
// replaced at the HTTP boundary: no test can reach the live API.
const requests: string[] = [];
let failuresLeft = 0;
mock.module("node-fetch", () => ({
  default: async (url: unknown) => {
    requests.push(String(url));
    if (failuresLeft > 0) {
      failuresLeft--;
      throw new Error("network error: socket hang up");
    }
    const text = JSON.stringify({ code: 200, success: true, data: { ok: true } });
    return { ok: true, status: 200, json: async () => JSON.parse(text), text: async () => text };
  },
}));
const { getServer } = await import("./server");
const { runWithRequestSource } = await import("./requestSource");

const active: Array<{ client: Client; server: ReturnType<typeof getServer> }> = [];
async function connect(source: "claude" | "chatgpt" = "claude") {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: source, tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey: "test-only" }]])));
  const client = new Client({ name: "gbp-create-once-test", version: "1" }, {});
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  active.push({ client, server });
  return client;
}
const textOf = (result: any): string => result?.content?.find((block: any) => block.type === "text")?.text ?? "";
const gbpCalls = () => requests.filter((url) => url.includes("/gbp/"));

afterEach(async () => {
  for (const { client, server } of active.splice(0)) {
    await client.close();
    await server.close();
  }
  requests.length = 0;
  failuresLeft = 0;
});

describe("Business Profile calls that add something are sent once", () => {
  test("a dropped connection on create post is not retried and says the result is unknown", async () => {
    const client = await connect();
    failuresLeft = 5;
    const result = await client.callTool({
      name: "manageLocalFalconGbpPosts",
      arguments: { action: "create", placeId: "ChIJN1t_tDeuEmsRUsoyG83frY4", summary: "Open late on Friday." },
    });
    expect(gbpCalls()).toHaveLength(1);
    expect(gbpCalls()[0]).toContain("/gbp/create-post/");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("the result is unknown");
    expect(textOf(result)).toContain("Check the profile before trying again");
  });

  test("create post still succeeds normally, with one request", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "manageLocalFalconGbpPosts",
      arguments: { action: "create", placeId: "ChIJN1t_tDeuEmsRUsoyG83frY4", summary: "Open late on Friday." },
    });
    expect(result.isError).toBeFalsy();
    expect(gbpCalls()).toHaveLength(1);
  });

  test("on the ChatGPT profile the same failure reads as an unconfirmed result", async () => {
    const client = await connect("chatgpt");
    failuresLeft = 5;
    const result = await client.callTool({
      name: "manageLocalFalconGbpPosts",
      arguments: { action: "create", placeId: "ChIJN1t_tDeuEmsRUsoyG83frY4", summary: "Open late on Friday." },
    });
    expect(gbpCalls()).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("The Local Falcon result could not be confirmed. The action may still be processing; check its status before trying again.");
  });

  test("a read is still retried after a dropped connection", async () => {
    const client = await connect();
    failuresLeft = 1;
    const result = await client.callTool({
      name: "getLocalFalconGbpProfile",
      arguments: { placeId: "ChIJN1t_tDeuEmsRUsoyG83frY4" },
    });
    expect(result.isError).toBeFalsy();
    expect(gbpCalls()).toHaveLength(2);
  }, 10000);
});
