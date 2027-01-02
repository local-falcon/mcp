import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import express from "express";
import type { Server } from "http";
import { setupOAuthRoutes } from "./routes";
import { resetBaseUrlCache } from "./baseUrl";
import { checkRedirectUri } from "./clientStore";
import { sourceAppForRedirectUri } from "./sourceApp";

// Copilot Studio, Azure AI Foundry, Power Automate and Microsoft's MCP server
// catalog sign in through Microsoft's connector relay. Its callbacks are
// /redirect, or /redirect/ plus one segment of letters, digits and dashes.
// Nothing else on those hosts is allowed, and PKCE stays required for every
// client.

const POWER_PLATFORM = "https://global.consent.azure-apim.net/redirect/localfalcon";
const POWER_PLATFORM_TEST = "https://global-test.consent.azure-apim.net/redirect/localfalcon";
// A connector that a customer adds by address in Copilot Studio.
const COPILOT_STUDIO = "https://global.consent.azure-apim.net/redirect/cr09c-5flocal-20falcon-20test-5fca20652cfa9328aa";

describe("Microsoft connector callbacks", () => {
  test("callbacks on Microsoft's connector relay are allowed", () => {
    for (const uri of [
      POWER_PLATFORM,
      POWER_PLATFORM_TEST,
      COPILOT_STUDIO,
      // Catalog connector named like Microsoft's MCP server list
      "https://global.consent.azure-apim.net/redirect/localfalconmcp",
      "https://global.consent.azure-apim.net/redirect/ahrefsmcp",
      // Azure AI Foundry per-connection id
      "https://global.consent.azure-apim.net/redirect/485ada2885714672ad61a30e33efd6d3",
      // Certified connectors with the shared callback
      "https://global.consent.azure-apim.net/redirect",
      "https://global-test.consent.azure-apim.net/redirect",
      // Default port and upper-case host are the same address
      "https://GLOBAL.consent.azure-apim.net:443/redirect/LocalFalcon",
    ]) {
      expect(checkRedirectUri(uri)).toEqual({ allowed: true, reason: "microsoft-connector" });
    }
  });

  test("other paths and lookalikes are not", () => {
    for (const uri of [
      "https://global.consent.azure-apim.net/redirect/",
      "https://global.consent.azure-apim.net/redirect/localfalcon/extra",
      "https://global.consent.azure-apim.net/redirect/local_falcon",
      "https://global.consent.azure-apim.net/redirect/local.falcon",
      "https://global.consent.azure-apim.net/redirect/a%2Fb",
      "https://global.consent.azure-apim.net/redirect/" + "a".repeat(201),
      "https://global.consent.azure-apim.net/redirectx",
      "https://global.consent.azure-apim.net/redirect-evil",
      "https://global.consent.azure-apim.net/other/localfalcon",
      "https://global.consent.azure-apim.net/",
      "https://global.consent.azure-apim.net/redirect/localfalcon?next=https://evil.test",
      "https://global.consent.azure-apim.net:8443/redirect/localfalcon",
      "https://global.consent.azure-apim.net/redirect/localfalcon#x",
      "https://user@global.consent.azure-apim.net/redirect/localfalcon",
      "http://global.consent.azure-apim.net/redirect/localfalcon",
      "https://consent.azure-apim.net/redirect/localfalcon",
      "https://logic-apis-eastus.consent.azure-apim.net/redirect",
      "https://evil.global.consent.azure-apim.net/redirect/localfalcon",
      "https://global.consent.azure-apim.net.evil.test/redirect/localfalcon",
      "https://evil.test/redirect/localfalcon",
    ]) {
      expect(checkRedirectUri(uri).allowed).toBe(false);
    }
  });

  test("Microsoft relay sign-ins are labelled copilot", () => {
    expect(sourceAppForRedirectUri(POWER_PLATFORM)).toBe("copilot");
    expect(sourceAppForRedirectUri(POWER_PLATFORM_TEST)).toBe("copilot");
    expect(sourceAppForRedirectUri(COPILOT_STUDIO)).toBe("copilot");
  });
});

let server: Server;
let base = "";
const savedBaseUrl = process.env.PUBLIC_BASE_URL;

beforeAll(async () => {
  process.env.PUBLIC_BASE_URL = "https://mcp.localfalcon.com";
  resetBaseUrlCache();
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  setupOAuthRoutes(app);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

afterAll(() => {
  server?.close();
  if (savedBaseUrl === undefined) delete process.env.PUBLIC_BASE_URL;
  else process.env.PUBLIC_BASE_URL = savedBaseUrl;
  resetBaseUrlCache();
});

function authorizeUrl(redirectUri: string, state: string, pkce: boolean): string {
  const q = new URLSearchParams({ response_type: "code", client_id: "any", redirect_uri: redirectUri, state });
  if (pkce) {
    q.set("code_challenge", "abc");
    q.set("code_challenge_method", "S256");
  }
  return `${base}/oauth/authorize?${q}`;
}

describe("Power Platform sign-in through the real routes", () => {
  test("with PKCE it reaches Local Falcon, labelled copilot", async () => {
    const res = await fetch(authorizeUrl(POWER_PLATFORM, "st-pp", true), { redirect: "manual" });
    expect(res.status).toBe(302);
    const upstream = new URL(res.headers.get("location") || "");
    expect(upstream.origin + upstream.pathname).toBe("https://app.localfalcon.com/oauth-v2/authorize");
    expect(upstream.searchParams.get("code_challenge")).toBe("abc");
    expect(upstream.searchParams.get("source_app")).toBe("copilot");

    const cb = await fetch(`${base}/oauth/callback?code=pp-code&state=st-pp`);
    expect(cb.status).toBe(200);
    expect(await cb.text()).toContain("global.consent.azure-apim.net/redirect/localfalcon?code=pp-code");
  });

  test("a Copilot Studio connector's own callback receives the code", async () => {
    const res = await fetch(authorizeUrl(COPILOT_STUDIO, "st-cs", true), { redirect: "manual" });
    expect(res.status).toBe(302);
    const cb = await fetch(`${base}/oauth/callback?code=cs-code&state=st-cs`);
    expect(cb.status).toBe(200);
    expect(await cb.text()).toContain(
      "global.consent.azure-apim.net/redirect/cr09c-5flocal-20falcon-20test-5fca20652cfa9328aa?code=cs-code"
    );
  });

  test("without PKCE it is refused, like every other client", async () => {
    const res = await fetch(authorizeUrl(POWER_PLATFORM, "st-pp-nopkce", false), { redirect: "manual" });
    expect(res.status).toBe(400);
    expect((await res.json()).error_description).toContain("PKCE is required");
  });

  test("the token step still requires code_verifier", async () => {
    const res = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: "c", redirect_uri: POWER_PLATFORM }).toString(),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error_description).toContain("PKCE is required");
  });
});
