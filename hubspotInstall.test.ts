import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import express from "express";
import type { Server } from "http";
import { HUBSPOT_INSTALL_PATH, hubspotReturnUrl, setupHubSpotInstall } from "./hubspotInstall";
import { resetBaseUrlCache } from "./oauth/baseUrl";

const realFetch = globalThis.fetch;
const saved = { url: process.env.PUBLIC_BASE_URL, id: process.env.HUBSPOT_CLIENT_ID, secret: process.env.HUBSPOT_CLIENT_SECRET };
let server: Server;
let base = "";
let sent: { url: string; body: URLSearchParams }[] = [];

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** Stands in for HubSpot. Anything else goes to the local test server. */
function fakeHubSpot(answer: () => Response): void {
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(typeof input === "string" ? input : input.url);
    if (url.startsWith(base)) return realFetch(input, init);
    sent.push({ url, body: new URLSearchParams(String(init?.body)) });
    return answer();
  }) as typeof fetch;
}

const tokens = () => Response.json({ access_token: "access-secret", refresh_token: "refresh-secret", hub_id: 1 });
const install = (query: Record<string, string>) =>
  realFetch(`${base}${HUBSPOT_INSTALL_PATH}?${new URLSearchParams(query)}`, { redirect: "manual" });

beforeAll(async () => {
  process.env.PUBLIC_BASE_URL = "https://mcp.example.com";
  resetBaseUrlCache();
  const app = express();
  setupHubSpotInstall(app);
  await new Promise<void>(resolve => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  sent = [];
  restore("HUBSPOT_CLIENT_ID", saved.id);
  restore("HUBSPOT_CLIENT_SECRET", saved.secret);
});

afterAll(() => {
  server?.close();
  restore("PUBLIC_BASE_URL", saved.url);
  resetBaseUrlCache();
});

function configure(): void {
  process.env.HUBSPOT_CLIENT_ID = "app-id";
  process.env.HUBSPOT_CLIENT_SECRET = "app-secret";
}

describe("HubSpot install page", () => {
  test("is off until both settings are present", async () => {
    fakeHubSpot(tokens);
    process.env.HUBSPOT_CLIENT_ID = "app-id";
    delete process.env.HUBSPOT_CLIENT_SECRET;
    expect((await install({ code: "c-1" })).status).toBe(404);
    expect(sent).toHaveLength(0);
  });

  test("exchanges the code once and returns to HubSpot", async () => {
    configure();
    fakeHubSpot(tokens);
    const res = await install({ code: "c-1", step: "finalize", returnUrl: "https://app-eu1.hubspot.com/done?x=1" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://app-eu1.hubspot.com/done?x=1");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://api.hubspot.com/oauth/2026-09/token");
    expect(Object.fromEntries(sent[0].body)).toEqual({
      grant_type: "authorization_code",
      client_id: "app-id",
      client_secret: "app-secret",
      redirect_uri: "https://mcp.example.com/hubspot/install",
      code: "c-1",
    });
  });

  test("a missing code is refused without calling HubSpot", async () => {
    configure();
    fakeHubSpot(tokens);
    expect((await install({ returnUrl: "https://app.hubspot.com/" })).status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  test("a refused or failed exchange is never shown as installed", async () => {
    configure();
    for (const [answer, status] of [
      [() => Response.json({ message: "bad code" }, { status: 400 }), 400],
      [() => new Response("down", { status: 503 }), 502],
      [() => { throw new Error("offline"); }, 502],
    ] as [() => Response, number][]) {
      fakeHubSpot(answer);
      const res = await install({ code: "c-1", returnUrl: "https://app.hubspot.com/done" });
      expect(res.status).toBe(status);
      expect(await res.text()).toContain("was not installed");
    }
  });

  test("the code, secret and tokens are never logged", async () => {
    configure();
    const lines: string[] = [];
    const real = { log: console.log, error: console.error };
    console.log = console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    try {
      fakeHubSpot(tokens);
      await install({ code: "one-time-code" });
      fakeHubSpot(() => Response.json({ message: "one-time-code refused" }, { status: 400 }));
      await install({ code: "one-time-code" });
    } finally {
      Object.assign(console, real);
    }
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toMatch(/one-time-code|app-secret|access-secret|refresh-secret/);
  });
});

test("only https addresses on hubspot.com are followed", () => {
  expect(hubspotReturnUrl("https://app.hubspot.com/a?b=c")).toBe("https://app.hubspot.com/a?b=c");
  for (const bad of [
    undefined, ["https://app.hubspot.com/"], "", "/relative", "javascript:alert(1)",
    "http://app.hubspot.com/", "https://evilhubspot.com/", "https://hubspot.com.evil.test/",
    "https://app.hubspot.com@evil.test/", "https://user@app.hubspot.com/", "https://app.hubspot.com:8443/",
  ]) {
    expect(hubspotReturnUrl(bad)).toBe("https://app.hubspot.com/");
  }
});
