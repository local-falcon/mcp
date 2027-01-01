import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import express from "express";
import type { Server } from "http";
import { setupOAuthRoutes } from "./routes";
import { resetBaseUrlCache } from "./baseUrl";
import { checkRedirectUri } from "./clientStore";
import { sourceAppForRedirectUri } from "./sourceApp";

// Microsoft's Power Platform connector for Local Falcon signs in through two
// exact consent callbacks. Only those two are allowed; every other connector
// on the same hosts is refused, and PKCE stays required for every client.

const POWER_PLATFORM = "https://global.consent.azure-apim.net/redirect/localfalcon";
const POWER_PLATFORM_TEST = "https://global-test.consent.azure-apim.net/redirect/localfalcon";

describe("Microsoft connector callbacks", () => {
  test("both Power Platform callbacks for this connector are allowed", () => {
    expect(checkRedirectUri(POWER_PLATFORM)).toEqual({ allowed: true, reason: "microsoft-connector" });
    expect(checkRedirectUri(POWER_PLATFORM_TEST)).toEqual({ allowed: true, reason: "microsoft-connector" });
  });

  test("other connectors and lookalikes on those hosts are not", () => {
    for (const uri of [
      "https://global.consent.azure-apim.net/redirect/otherconnector",
      "https://global.consent.azure-apim.net/redirect/localfalcon2",
      "https://global.consent.azure-apim.net/redirect",
      "https://global.consent.azure-apim.net/redirect/localfalcon/extra",
      "https://global.consent.azure-apim.net/redirect/localfalcon#x",
      "https://user@global.consent.azure-apim.net/redirect/localfalcon",
      "http://global.consent.azure-apim.net/redirect/localfalcon",
      "https://evil.test/redirect/localfalcon",
      "https://global.consent.azure-apim.net.evil.test/redirect/localfalcon",
    ]) {
      expect(checkRedirectUri(uri).allowed).toBe(false);
    }
  });

  test("Power Platform sign-ins are labelled copilot", () => {
    expect(sourceAppForRedirectUri(POWER_PLATFORM)).toBe("copilot");
    expect(sourceAppForRedirectUri(POWER_PLATFORM_TEST)).toBe("copilot");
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
