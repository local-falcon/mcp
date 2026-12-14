import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getServer } from "./server";
import { runWithRequestSource } from "./requestSource";
import { BUSINESS_ARGUMENT_DESCRIPTION, SKILL_URI_PREFIX, STARTER_PROMPTS, findSkillFiles } from "./promptsAndSkills";

// Starter prompts, skill files as resources and the widget's older addresses.
// Nothing here calls the Local Falcon API.
const active: Array<{ client: Client; server: ReturnType<typeof getServer> }> = [];

async function connect(profile: "normal" | "chatgpt") {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: profile === "chatgpt" ? "chatgpt" : "claude", tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey: "test-only" }]])));
  const client = new Client({ name: "prompts-skills-test", version: "1" }, {});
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
const SKILLS_DIR = path.resolve(import.meta.dir, "plugins/local-falcon/skills");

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

  test("the normal profile lists all five, each with one optional business field", async () => {
    const client = await connect("normal");
    expect(client.getServerCapabilities()?.prompts).toBeDefined();
    const { prompts } = await client.listPrompts();
    expect(prompts.map(p => p.name)).toEqual(STARTER_PROMPTS.map(p => p.name));
    for (const prompt of prompts) {
      expect(prompt.title).toBe(STARTER_PROMPTS.find(p => p.name === prompt.name)!.title);
      expect(prompt.arguments).toEqual([{ name: "business", description: BUSINESS_ARGUMENT_DESCRIPTION, required: false }]);
    }
  });

  test("a prompt sends its text, with the business on its own line when one is given", async () => {
    const client = await connect("normal");
    const plain = await client.getPrompt({ name: "gbp-audit", arguments: {} });
    expect(plain.messages).toEqual([{ role: "user", content: { type: "text", text: STARTER_PROMPTS[1].text } }]);
    const named = await client.getPrompt({ name: "ai-visibility-audit", arguments: { business: "  House of Blues Orlando " } });
    expect((named.messages[0].content as any).text).toBe(`${STARTER_PROMPTS[4].text}\n\nBusiness: House of Blues Orlando`);
  });

  test("the ChatGPT profile has no prompts", async () => {
    const client = await connect("chatgpt");
    expect(client.getServerCapabilities()?.prompts).toBeUndefined();
  });
});

describe("skill files as resources", () => {
  const skills = findSkillFiles(import.meta.dir)!;

  test("every markdown file of both skills is found", () => {
    expect(skills.files).toContain("local-falcon-mcp/SKILL.md");
    expect(skills.files).toContain("local-falcon/SKILL.md");
    expect(skills.files.every(file => file.endsWith(".md"))).toBe(true);
    expect(skills.files.length).toBe(12);
  });

  test("the normal profile lists each one and serves it byte for byte", async () => {
    const client = await connect("normal");
    const { resources } = await client.listResources();
    const listed = resources.filter(r => r.uri.startsWith(SKILL_URI_PREFIX));
    expect(listed.map(r => r.uri).sort()).toEqual(skills.files.map(f => `${SKILL_URI_PREFIX}${f}`).sort());
    for (const file of skills.files) {
      const { contents } = await client.readResource({ uri: `${SKILL_URI_PREFIX}${file}` });
      expect(contents[0].mimeType).toBe("text/markdown");
      expect((contents[0] as any).text).toBe(fs.readFileSync(path.join(SKILLS_DIR, ...file.split("/")), "utf-8"));
    }
  });

  test("the ChatGPT profile serves no skill files", async () => {
    const client = await connect("chatgpt");
    const { resources } = await client.listResources();
    expect(resources.some(r => r.uri.startsWith(SKILL_URI_PREFIX))).toBe(false);
    await expect(client.readResource({ uri: `${SKILL_URI_PREFIX}local-falcon/SKILL.md` })).rejects.toThrow();
  });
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
