import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import express from "express";
import type { Server } from "http";
import { setupOAuthRoutes } from "./routes";
import { resetBaseUrlCache } from "./baseUrl";

// Route-level check: the real /oauth/authorize and /oauth/token handlers pass
// the AI app's label to Local Falcon. The upstream token endpoint is faked by
// swapping globalThis.fetch for the duration of the token test only.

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

async function authorize(redirectUri: string, state: string): Promise<URL> {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: "any",
    redirect_uri: redirectUri,
    state,
    code_challenge: "abc",
    code_challenge_method: "S256",
  });
  const res = await fetch(`${base}/oauth/authorize?${q}`, { redirect: "manual" });
  expect(res.status).toBe(302);
  return new URL(res.headers.get("location") || "");
}

describe("/oauth/authorize forwards source_app to Local Falcon", () => {
  test("Claude", async () => {
    const loc = await authorize("https://claude.ai/api/mcp/auth_callback", "st-claude");
    expect(loc.origin + loc.pathname).toBe("https://app.localfalcon.com/oauth-v2/authorize");
    expect(loc.searchParams.get("source_app")).toBe("claude");
  });

  test("Meta AI", async () => {
    process.env.ADDITIONAL_TRUSTED_REDIRECT_DOMAINS = "agent.meta.ai";
    const { resetTrustedDomainCache } = await import("./clientStore");
    resetTrustedDomainCache();
    const loc = await authorize("https://agent.meta.ai/api/hatch/oauth/callback", "st-meta");
    expect(loc.searchParams.get("source_app")).toBe("meta_ai");
    delete process.env.ADDITIONAL_TRUSTED_REDIRECT_DOMAINS;
    resetTrustedDomainCache();
  });

  test("desktop client on loopback", async () => {
    const loc = await authorize("http://localhost:33418/cb", "st-local");
    expect(loc.searchParams.get("source_app")).toBe("local");
  });
});

test("/oauth/callback delivers the authorization code without logging it", async () => {
  const location = await authorize("https://claude.ai/api/mcp/auth_callback", "st-log");
  const lines: string[] = [];
  const real = { log: console.log, error: console.error };
  console.log = console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  let page: string;
  try {
    const res = await fetch(`${base}/oauth/callback?code=one-time-code&state=${location.searchParams.get("state")}`);
    expect(res.status).toBe(200);
    page = await res.text();
  } finally {
    Object.assign(console, real);
  }
  expect(page).toContain("one-time-code");
  expect(lines.join("\n")).toContain("will redirect to: https://claude.ai");
  expect(lines.join("\n")).not.toContain("one-time-code");
});

test("/oauth/callback sends a desktop app its code and state", async () => {
  const app = "cursor://anysphere.cursor-mcp/oauth/callback";
  const location = await authorize(app, "st-app");
  expect(location.searchParams.get("source_app")).toBe("cursor");
  const res = await fetch(`${base}/oauth/callback?code=c-1&state=st-app`);
  expect(res.status).toBe(200);
  expect(await res.text()).toContain(`<a href="${app}?code=c-1&amp;state=st-app">`);
});

describe("/oauth/token sends source_app to Local Falcon", () => {
  test("ChatGPT token exchange", async () => {
    const realFetch = globalThis.fetch;
    let upstreamBody = "";
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("https://app.localfalcon.com/oauth-v2/token")) {
        upstreamBody = String(init?.body ?? "");
        return new Response(JSON.stringify({ success: true, data: { api_key: "k123" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      const res = await realFetch(`${base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: "c1",
          code_verifier: "v1",
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
        }).toString(),
      });
      expect(res.status).toBe(200);
      const sent = new URLSearchParams(upstreamBody);
      expect(sent.get("source_app")).toBe("chatgpt");
      expect(sent.get("redirect_uri")).toBe("https://mcp.localfalcon.com/oauth/callback");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
