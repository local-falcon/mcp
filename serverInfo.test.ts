import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  REGISTRATION_LOGO_URI, SERVER_DESCRIPTION, SERVER_ICONS, SERVER_ICON_PNG_BASE64, SERVER_INSTRUCTIONS, SERVER_TITLE, SERVER_WEBSITE_URL,
} from "./serverInfo";
import { getServer } from "./server";
import { runWithRequestSource } from "./requestSource";

// What a client receives from `initialize`, before it lists a single tool: the
// instructions an AI app reads, and the details a client shows for the server.
// Nothing here calls the Local Falcon API.
const active: Array<{ client: Client; server: ReturnType<typeof getServer> }> = [];

async function connect(profile: "normal" | "chatgpt") {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: profile === "chatgpt" ? "chatgpt" : "claude", tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey: "test-only" }]])));
  const client = new Client({ name: "server-info-test", version: "1" }, {});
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

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const CHATGPT_EXCLUDED = ["getLocalFalconGoogleBusinessLocations", "getLocalFalconRankingAtCoordinate", "getLocalFalconKeywordAtCoordinate"];
// Clients that enforce a size limit on the server details drop all of them,
// icon and title included, when the limit is passed.
const SERVER_INFO_LIMIT = 16_000;
const ICON_BYTES_LIMIT = 6_144;

describe("server instructions", () => {
  test("the instructions are the approved text", () => {
    // The text was approved as written. A change to it needs a new approval and a new hash here.
    expect(SERVER_INSTRUCTIONS).toBe(SERVER_INSTRUCTIONS.trim());
    expect(SERVER_INSTRUCTIONS).not.toContain("\r");
    expect(SERVER_INSTRUCTIONS).toHaveLength(3268);
    // Some clients cut instructions at 4,096 characters.
    expect(SERVER_INSTRUCTIONS.length).toBeLessThan(4096);
    expect(createHash("sha256").update(SERVER_INSTRUCTIONS, "utf8").digest("hex"))
      .toBe("694b47c4240372f48a2ebf51dad5dda4369f019c54bfa05ec4f1efe472d38e78");
  });

  test("the instructions are safe for every app", async () => {
    // One text goes to every client, the ChatGPT profile included.
    expect(SERVER_INSTRUCTIONS).not.toMatch(/purchas|upgrade|pricing|checkout|recharge|subscription|\bplans?\b|\bbuy\b/i);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/\brank/i);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/ChatGPT|Gemini|Overviews|AI Mode|Grok/);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/Share of AI Visibility/i);
    for (const name of CHATGPT_EXCLUDED) expect(SERVER_INSTRUCTIONS).not.toContain(name);

    const chatgptTools = new Set((await (await connect("chatgpt")).listTools()).tools.map(t => t.name));
    const named = SERVER_INSTRUCTIONS.match(/\b[a-z][A-Za-z]*(?:LocalFalcon|FalconGuard)[A-Za-z]*\b/g) ?? [];
    expect(named.sort()).toEqual(["listAllLocalFalconLocations", "submitLocalFalconFeedback"]);
    for (const name of named) expect(chatgptTools.has(name), name).toBe(true);
  });

  test("both profiles receive the same instructions, title, website and one-line description", async () => {
    expect(SERVER_TITLE).toBe("Local Falcon");
    expect(SERVER_WEBSITE_URL).toBe("https://www.localfalcon.com");
    expect(SERVER_DESCRIPTION).toBe("AI visibility, local search intelligence, and Google Business Profile management platform");
    for (const profile of ["normal", "chatgpt"] as const) {
      const client = await connect(profile);
      expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
      const info: any = client.getServerVersion();
      // The name is unchanged: analytics and clients may key on it.
      expect(info.name).toBe("Local Falcon MCP Server");
      expect(info.title).toBe(SERVER_TITLE);
      expect(info.websiteUrl).toBe(SERVER_WEBSITE_URL);
      expect(info.description).toBe(SERVER_DESCRIPTION);
      expect(info.version).toBe(JSON.parse(readFileSync("package.json", "utf8")).version);
      expect(Object.keys(info).sort()).toEqual(["description", "icons", "name", "title", "version", "websiteUrl"]);
    }
  });

  test("the server details fit Claude's limit", async () => {
    for (const profile of ["normal", "chatgpt"] as const) {
      const info = (await connect(profile)).getServerVersion();
      expect(JSON.stringify(info).length).toBeLessThan(SERVER_INFO_LIMIT);
    }
  });

  test("the long guide is no longer sent in the description", async () => {
    for (const profile of ["normal", "chatgpt"] as const) {
      const info: any = (await connect(profile)).getServerVersion();
      expect(info.description).not.toContain("\n");
      expect(info.description.length).toBeLessThan(200);
    }
    expect(readFileSync("server.ts", "utf8")).not.toMatch(/Share of AI Visibility/i);
  });
});

describe("server icon", () => {
  test("the icon is a small inline PNG", async () => {
    expect(SERVER_ICONS).toHaveLength(1);
    const [icon] = SERVER_ICONS;
    expect(icon.mimeType).toBe("image/png");
    expect(icon.sizes).toEqual(["64x64"]);
    expect(icon.src).toBe(`data:image/png;base64,${SERVER_ICON_PNG_BASE64}`);
    const bytes = Buffer.from(SERVER_ICON_PNG_BASE64, "base64");
    expect(bytes.toString("base64")).toBe(SERVER_ICON_PNG_BASE64);
    expect([...bytes.subarray(0, 8)]).toEqual(PNG_SIGNATURE);
    expect(bytes.readUInt32BE(16)).toBe(64);
    expect(bytes.readUInt32BE(20)).toBe(64);
    expect(bytes.length).toBeLessThanOrEqual(ICON_BYTES_LIMIT);
    expect(bytes.equals(readFileSync("assets/icons/server-icon-64.png"))).toBe(true);
    // Both profiles are sent that one icon and no inline SVG, which some clients discard.
    for (const profile of ["normal", "chatgpt"] as const) {
      const info: any = (await connect(profile)).getServerVersion();
      expect(info.icons).toEqual(SERVER_ICONS);
      expect(JSON.stringify(info)).not.toContain("image/svg+xml");
    }
  });

  test("the favicon is served", async () => {
    const { SessionManager, createUnifiedServer } = await import("./index");
    const manager = new SessionManager();
    const listener = createUnifiedServer(manager, ["http"]).listen(0, "127.0.0.1");
    await new Promise<void>(resolve => listener.once("listening", resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${(listener.address() as any).port}/favicon.ico`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(response.headers.get("cache-control")).toBe("public, max-age=86400");
      const body = Buffer.from(await response.arrayBuffer());
      expect(body.equals(Buffer.from(SERVER_ICON_PNG_BASE64, "base64"))).toBe(true);
    } finally {
      await manager.cleanup();
      listener.closeAllConnections();
      await new Promise<void>(resolve => listener.close(() => resolve()));
    }
  });

  test("the registration logo is an address that exists on the public site", () => {
    expect(REGISTRATION_LOGO_URI).toBe("https://www.localfalcon.com/uploads/local-falcon-mcp-logo.svg");
  });
});
