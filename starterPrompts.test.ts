import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getServer } from "./server";
import { runWithRequestSource } from "./requestSource";
import { STARTER_PROMPTS } from "./starterPrompts";

// Starter prompts and the widget's older addresses.
// Nothing here calls the Local Falcon API.
const active: Array<{ client: Client; server: ReturnType<typeof getServer> }> = [];

async function connect(profile: "normal" | "chatgpt") {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: profile === "chatgpt" ? "chatgpt" : "claude", tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey: "test-only" }]])));
  const client = new Client({ name: "starter-prompts-test", version: "1" }, {});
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
});

const WIDGET = "ui://reports/geogrid-heatmap";

describe("starter prompts", () => {
  test("the approved names, titles and texts, in order", () => {
    expect(STARTER_PROMPTS.map(p => [p.name, p.title, p.text])).toEqual([
      ["scan-report-latest", "Review my latest scan", "Show my most recent scan report and explain where I perform well and where I don't."],
      ["gbp-audit", "Audit my Google Business Profile", "Audit my Google Business Profile and tell me what is missing or out of date so we can fix it here."],
      ["competitor-comparison", "Compare me with my competitors", "Compare my visibility and reviews with my top competitors."],
      ["reply-to-reviews", "Reply to my reviews", "Show my recent Google reviews that have no reply yet and draft a reply to each, for me to approve before anything is posted."],
      ["ai-visibility-audit", "Audit my AI visibility", "How does my business show up in AI search and AI assistants? Start from my existing reports, and tell me if you recommend a fresh scan."],
    ]);
  });

  test("the normal profile lists all five, with no arguments", async () => {
    const client = await connect("normal");
    expect(client.getServerCapabilities()?.prompts).toBeDefined();
    const { prompts } = await client.listPrompts();
    expect(prompts.map(p => p.name)).toEqual(STARTER_PROMPTS.map(p => p.name));
    for (const prompt of prompts) {
      expect(prompt.title).toBe(STARTER_PROMPTS.find(p => p.name === prompt.name)!.title);
      expect(prompt.arguments ?? []).toEqual([]);
    }
  });

  test("each prompt sends its text as one user message", async () => {
    const client = await connect("normal");
    for (const prompt of STARTER_PROMPTS) {
      const result = await client.getPrompt({ name: prompt.name });
      expect(result.messages).toEqual([{ role: "user", content: { type: "text", text: prompt.text } }]);
    }
  });

  test("the ChatGPT profile has no prompts", async () => {
    const client = await connect("chatgpt");
    expect(client.getServerCapabilities()?.prompts).toBeUndefined();
  });
});

test("no skill files are served as resources on either profile", async () => {
  for (const profile of ["normal", "chatgpt"] as const) {
    const client = await connect(profile);
    const { resources } = await client.listResources();
    expect(resources.some(r => r.uri.startsWith("localfalcon://skills/"))).toBe(false);
  }
});

describe("heatmap widget addresses", () => {
  const widgetUris = (resources: Array<{ uri: string }>) => resources.map(r => r.uri).filter(uri => uri.startsWith(WIDGET)).sort();

  test("the normal profile lists the widget once, at v1.4.17", async () => {
    const client = await connect("normal");
    expect(widgetUris((await client.listResources()).resources)).toEqual([`${WIDGET}/v1.4.17`]);
  });

  test("the ChatGPT profile lists v1.4.16 and v1.4.17 as before", async () => {
    const client = await connect("chatgpt");
    expect(widgetUris((await client.listResources()).resources)).toEqual([`${WIDGET}/v1.4.16`, `${WIDGET}/v1.4.17`]);
  });

  for (const profile of ["normal", "chatgpt"] as const) {
    test(`${profile} profile: every address serves the same widget`, async () => {
      const client = await connect(profile);
      const read = async (uri: string) => (await client.readResource({ uri })).contents[0] as any;
      const current = await read(`${WIDGET}/v1.4.17`);
      expect(current.text).toContain("<html");
      for (const uri of [`${WIDGET}/v1.4.16`, WIDGET]) {
        const older = await read(uri);
        expect(older.uri).toBe(uri);
        expect(older.mimeType).toBe("text/html;profile=mcp-app");
        expect(older.text).toBe(current.text);
        expect(older._meta).toEqual(current._meta);
      }
      await expect(read(`${WIDGET}/v9.9.9`)).rejects.toThrow();
    });
  }
});
