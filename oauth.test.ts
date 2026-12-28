import { afterEach, describe, expect, test } from "bun:test";
import { checkRedirectUri, resetTrustedDomainCache } from "./oauth/clientStore";

// The redirect_uri allowlist is the only hard control protecting authorization
// codes: the server issues one shared static client_id by design, so the
// upstream consent screen cannot distinguish a legitimate integration from an
// attacker's. These cases pin the boundaries named in clientStore.ts's own doc
// comment.

afterEach(() => {
  delete process.env.ADDITIONAL_TRUSTED_REDIRECT_DOMAINS;
  delete process.env.ADDITIONAL_TRUSTED_REDIRECT_URIS;
  resetTrustedDomainCache();
});

describe("checkRedirectUri — allowed", () => {
  test("loopback hosts, with and without ports (RFC 8252 §7.3)", () => {
    for (const uri of [
      "http://localhost/cb",
      "http://localhost:33418/cb",
      "http://127.0.0.1:9000/cb",
      "http://[::1]:9000/cb",
      "https://127.0.0.1:9000/cb",
    ]) {
      const decision = checkRedirectUri(uri);
      expect(decision.allowed).toBe(true);
      expect(decision.reason).toBe("loopback");
    }
  });

  test("trusted platform hosts and their subdomains", () => {
    for (const uri of [
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "https://auth.openai.com/cb",
      "https://claude.ai/api/mcp/auth_callback",
      "https://claude.com/cb",
      "https://vscode.dev/redirect",
      "https://insiders.vscode.dev/redirect",
      "https://cursor.com/cb",
      "https://chat.mistral.ai/cb",
      "https://perplexity.ai/cb",
      "https://gemini.google.com/cb",
      "https://copilot.microsoft.com/cb",
      "https://localfalcon.com/cb",
    ]) {
      const decision = checkRedirectUri(uri);
      expect(decision.allowed).toBe(true);
      expect(decision.reason).toBe("trusted-domain");
    }
  });
});

describe("checkRedirectUri — desktop app addresses", () => {
  const cursor = "cursor://anysphere.cursor-mcp/oauth/callback";

  test("Cursor's address is allowed", () => {
    expect(checkRedirectUri(cursor)).toEqual({ allowed: true, reason: "trusted-app" });
  });

  test("no other app address is", () => {
    for (const uri of [
      "cursor://anysphere.cursor-mcp/oauth/other",
      "cursor://evil.test/oauth/callback",
      "claude://claude.ai/mcp-auth-callback/sdk",
      "vscode://anysphere.cursor-mcp/oauth/callback",
      `${cursor}/`,
      `${cursor}?next=https://evil.test`,
    ]) {
      expect(checkRedirectUri(uri).reason).toStartWith("disallowed-scheme:");
    }
    expect(checkRedirectUri(`${cursor}#x`).reason).toBe("fragment-not-allowed");
    expect(checkRedirectUri("cursor://user@anysphere.cursor-mcp/oauth/callback").reason).toBe("userinfo-not-allowed");
  });

  test("the environment settings cannot add another app address", () => {
    process.env.ADDITIONAL_TRUSTED_REDIRECT_URIS = "other-app://callback/oauth";
    resetTrustedDomainCache();
    expect(checkRedirectUri("other-app://callback/oauth").allowed).toBe(false);
  });
});

describe("checkRedirectUri — denied", () => {
  test("hosts that merely resemble a trusted domain", () => {
    // Boundary matching must require a literal "." before the trusted domain,
    // and must key on the real host rather than anything that looks like one.
    for (const uri of [
      "https://evilchatgpt.com/cb",
      "https://chatgpt.com.evil.test/cb",
      "https://notclaude.ai/cb",
      "https://attacker-controlled-test.example.org/cb",
      "https://example.com/cb1",
    ]) {
      expect(checkRedirectUri(uri)).toEqual({ allowed: false, reason: "host-not-trusted" });
    }
  });

  test("mega-domains are not trusted as bare domains", () => {
    // google.com and microsoft.com host large amounts of unrelated user content
    // and have well-known open redirects; only the product hosts are listed.
    expect(checkRedirectUri("https://anything.google.com/cb").allowed).toBe(false);
    expect(checkRedirectUri("https://google.com/cb").allowed).toBe(false);
    expect(checkRedirectUri("https://anything.microsoft.com/cb").allowed).toBe(false);
  });

  test("userinfo cannot be used to disguise a hostile host", () => {
    // Resolves to host evil.test, not chatgpt.com.
    expect(checkRedirectUri("https://chatgpt.com@evil.test/cb")).toEqual({
      allowed: false,
      reason: "userinfo-not-allowed",
    });
    expect(checkRedirectUri("https://user:pass@chatgpt.com/cb")).toEqual({
      allowed: false,
      reason: "userinfo-not-allowed",
    });
  });

  test("non-https schemes, including script-bearing ones", () => {
    expect(checkRedirectUri("javascript:alert(document.domain)").reason).toBe(
      "disallowed-scheme:javascript:"
    );
    expect(checkRedirectUri("data:text/html,<script>1</script>").reason).toBe(
      "disallowed-scheme:data:"
    );
    expect(checkRedirectUri("file:///etc/passwd").reason).toBe("disallowed-scheme:file:");
  });

  test("http is rejected for non-loopback hosts (no downgrade)", () => {
    expect(checkRedirectUri("http://chatgpt.com/cb")).toEqual({
      allowed: false,
      reason: "http-requires-loopback-host",
    });
  });

  test("fragments are rejected (RFC 6749 §3.1.2)", () => {
    expect(checkRedirectUri("https://chatgpt.com/cb#frag")).toEqual({
      allowed: false,
      reason: "fragment-not-allowed",
    });
  });

  test("malformed URIs", () => {
    for (const uri of ["not a uri", "", "://nope"]) {
      expect(checkRedirectUri(uri)).toEqual({ allowed: false, reason: "malformed-uri" });
    }
  });
});

describe("checkRedirectUri — ADDITIONAL_TRUSTED_REDIRECT_DOMAINS", () => {
  test("an operator-listed domain and its subdomains become trusted", () => {
    expect(checkRedirectUri("https://selfhosted.example/cb").allowed).toBe(false);

    process.env.ADDITIONAL_TRUSTED_REDIRECT_DOMAINS = "selfhosted.example";
    resetTrustedDomainCache();

    expect(checkRedirectUri("https://selfhosted.example/cb").allowed).toBe(true);
    expect(checkRedirectUri("https://sub.selfhosted.example/cb").allowed).toBe(true);
    // Still scoped — an unlisted host gains nothing.
    expect(checkRedirectUri("https://other.example/cb").allowed).toBe(false);
  });

  test("malformed entries are ignored rather than widening the policy", () => {
    process.env.ADDITIONAL_TRUSTED_REDIRECT_DOMAINS =
      "ok.example, bad host!, https://nope.com, *.wild.example";
    resetTrustedDomainCache();

    expect(checkRedirectUri("https://ok.example/cb").allowed).toBe(true);
    expect(checkRedirectUri("https://nope.com/cb").allowed).toBe(false);
    expect(checkRedirectUri("https://wild.example/cb").allowed).toBe(false);
    expect(checkRedirectUri("https://anything.wild.example/cb").allowed).toBe(false);
  });

  test("the operator escape hatch still cannot bypass scheme or structure rules", () => {
    process.env.ADDITIONAL_TRUSTED_REDIRECT_DOMAINS = "selfhosted.example";
    resetTrustedDomainCache();

    expect(checkRedirectUri("http://selfhosted.example/cb").allowed).toBe(false);
    expect(checkRedirectUri("https://selfhosted.example/cb#f").allowed).toBe(false);
    expect(checkRedirectUri("https://u:p@selfhosted.example/cb").allowed).toBe(false);
  });
});

describe("checkRedirectUri — ADDITIONAL_TRUSTED_REDIRECT_URIS", () => {
  const setUris = (value: string) => {
    process.env.ADDITIONAL_TRUSTED_REDIRECT_URIS = value;
    resetTrustedDomainCache();
  };

  test("an exact listed URI is allowed, and nothing around it is", () => {
    expect(checkRedirectUri("https://partner.example/oauth/callback").allowed).toBe(false);

    setUris("https://partner.example/oauth/callback");

    expect(checkRedirectUri("https://partner.example/oauth/callback")).toEqual({
      allowed: true,
      reason: "operator-allowlisted-uri",
    });
    // Exact means exact: no sibling paths, no subdomains, no bare host.
    expect(checkRedirectUri("https://partner.example/oauth/other").allowed).toBe(false);
    expect(checkRedirectUri("https://partner.example/").allowed).toBe(false);
    expect(checkRedirectUri("https://sub.partner.example/oauth/callback").allowed).toBe(false);
  });

  test("equivalent spellings of the same URI match", () => {
    setUris("https://Partner.Example:443/oauth/callback");
    // Host and scheme case-fold, and the default port is implied.
    expect(checkRedirectUri("https://partner.example/oauth/callback").allowed).toBe(true);
    expect(checkRedirectUri("https://PARTNER.example/oauth/callback").allowed).toBe(true);
    // Paths are case-sensitive, so this is a different endpoint.
    expect(checkRedirectUri("https://partner.example/OAuth/Callback").allowed).toBe(false);
  });

  test("the query string is part of the identity", () => {
    setUris("https://partner.example/cb?tenant=a");
    expect(checkRedirectUri("https://partner.example/cb?tenant=a").allowed).toBe(true);
    expect(checkRedirectUri("https://partner.example/cb?tenant=b").allowed).toBe(false);
    expect(checkRedirectUri("https://partner.example/cb").allowed).toBe(false);
  });

  test("multiple entries, and whitespace around them, are handled", () => {
    setUris(" https://a.example/cb ,https://b.example/cb ");
    expect(checkRedirectUri("https://a.example/cb").allowed).toBe(true);
    expect(checkRedirectUri("https://b.example/cb").allowed).toBe(true);
    expect(checkRedirectUri("https://c.example/cb").allowed).toBe(false);
  });

  test("loopback http is accepted as an entry; other http is not", () => {
    setUris("http://127.0.0.1:5173/cb,http://insecure.example/cb");
    expect(checkRedirectUri("http://127.0.0.1:5173/cb").allowed).toBe(true);
    expect(checkRedirectUri("http://insecure.example/cb").allowed).toBe(false);
  });

  test("entries that could never be valid targets are ignored", () => {
    setUris(
      "javascript:alert(1),data:text/html;base64_,https://ok.example/cb#frag," +
        "https://u:p@ok.example/cb,not-a-uri,partner.example/cb"
    );
    // A dangerous entry cannot take effect: scheme/fragment/userinfo are
    // rejected before any allowlist is consulted.
    expect(checkRedirectUri("javascript:alert(1)").allowed).toBe(false);
    expect(checkRedirectUri("https://ok.example/cb#frag").allowed).toBe(false);
    expect(checkRedirectUri("https://u:p@ok.example/cb").allowed).toBe(false);
    // And none of them accidentally allowlisted the bare host.
    expect(checkRedirectUri("https://ok.example/cb").allowed).toBe(false);
    expect(checkRedirectUri("https://partner.example/cb").allowed).toBe(false);
  });

  test("it composes with the domains list rather than replacing it", () => {
    process.env.ADDITIONAL_TRUSTED_REDIRECT_DOMAINS = "domainwide.example";
    setUris("https://exact.example/cb");

    expect(checkRedirectUri("https://exact.example/cb").reason).toBe("operator-allowlisted-uri");
    expect(checkRedirectUri("https://anything.domainwide.example/x").reason).toBe("trusted-domain");
    expect(checkRedirectUri("https://chatgpt.com/cb").reason).toBe("trusted-domain");
    expect(checkRedirectUri("https://neither.example/cb").allowed).toBe(false);
  });
});

describe("POST /register redirect_uri policy", () => {
  // Mirrors the decision logic in index.ts's /register handler: structurally
  // impossible URIs are refused outright; a registration with no usable URI is
  // refused because it could never complete a flow; a mix is accepted.
  type Outcome = "reject-malformed" | "reject-no-usable" | "accept";

  const classify = (uris: string[]): Outcome => {
    const decisions = uris.map((uri) => checkRedirectUri(uri));
    if (decisions.some((d) => !d.allowed && d.reason !== "host-not-trusted")) {
      return "reject-malformed";
    }
    if (decisions.length > 0 && !decisions.some((d) => d.allowed)) {
      return "reject-no-usable";
    }
    return "accept";
  };

  test("the reported reproduction is now refused", () => {
    expect(classify(["https://example.com/cb1"])).toBe("reject-no-usable");
    expect(classify(["https://attacker-controlled-test.example.org/cb"])).toBe(
      "reject-no-usable"
    );
  });

  test("legitimate single-callback registrations are accepted", () => {
    expect(classify(["https://chatgpt.com/cb"])).toBe("accept");
    expect(classify(["http://127.0.0.1:33418/cb"])).toBe("accept");
  });

  test("Cursor's three addresses in one registration are accepted", () => {
    expect(classify([
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "https://www.cursor.com/agents/mcp/oauth/callback",
      "http://localhost:8787/callback",
    ])).toBe("accept");
  });

  test("a mix containing a usable callback is accepted", () => {
    // Protects a register-one/authorize-with-another client we cannot inspect.
    expect(classify(["https://untrusted.example/cb", "https://chatgpt.com/cb"])).toBe("accept");
  });

  test("structurally impossible URIs are refused even alongside a usable one", () => {
    expect(classify(["https://chatgpt.com/cb", "javascript:alert(1)"])).toBe("reject-malformed");
  });

  test("an absent redirect_uris list is left alone", () => {
    // Pre-existing behaviour: nothing to validate, so nothing to refuse.
    expect(classify([])).toBe("accept");
  });

  test("the registration response names a logo that exists, and keeps its shape", async () => {
    const { SessionManager, createUnifiedServer } = await import("./index");
    const { REGISTRATION_LOGO_URI } = await import("./serverInfo");
    const manager = new SessionManager();
    const listener = createUnifiedServer(manager, ["http"]).listen(0, "127.0.0.1");
    await new Promise<void>(resolve => listener.once("listening", resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${(listener.address() as any).port}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "Registration Test", redirect_uris: ["http://127.0.0.1:33418/cb"] }),
      });
      expect(response.status).toBe(201);
      const body = await response.json() as Record<string, unknown>;
      expect(body.logo_uri).toBe(REGISTRATION_LOGO_URI);
      expect(REGISTRATION_LOGO_URI).toMatch(/^https:\/\/www\.localfalcon\.com\//);
      expect(Object.keys(body).sort()).toEqual([
        "client_id", "client_id_issued_at", "client_name", "grant_types", "logo_uri", "redirect_uris", "response_types", "token_endpoint_auth_method",
      ]);
      expect(body.client_name).toBe("Registration Test");
      expect(body.redirect_uris).toEqual(["http://127.0.0.1:33418/cb"]);
      expect(body).not.toHaveProperty("client_secret");
    } finally {
      await manager.cleanup();
      listener.closeAllConnections();
      await new Promise<void>(resolve => listener.close(() => resolve()));
    }
  });
});

// ── Refresh tokens ───────────────────────────────────────────────────────────
// Tokens are sealed, not stored, so they must survive a restart (a fresh module
// state with the same secret) and must not invalidate each other per API key —
// both previously sent refresh-honouring clients (Grok) back to the login screen.

import {
  sealRefreshToken,
  openRefreshToken,
  redeemRefreshToken,
  revokeRefreshTokensForApiKey,
  resetRefreshTokenState,
  REFRESH_TOKEN_TTL_MS,
  REUSE_GRACE_MS,
} from "./oauth/refreshToken";

describe("refresh tokens", () => {
  const withSecret = (secret: string) => {
    process.env.OAUTH_REFRESH_TOKEN_SECRET = secret;
    resetRefreshTokenState();
  };
  afterEach(() => {
    delete process.env.OAUTH_REFRESH_TOKEN_SECRET;
    resetRefreshTokenState();
  });

  test("round-trips and survives a restart with the same secret", () => {
    withSecret("a".repeat(64));
    const token = sealRefreshToken("api-key-1");
    expect(token.startsWith("lfr1.")).toBe(true);
    resetRefreshTokenState(); // simulated restart: all in-memory state gone
    expect(openRefreshToken(token)?.apiKey).toBe("api-key-1");
  });

  test("rejects a token sealed under a different secret", () => {
    withSecret("a".repeat(64));
    const token = sealRefreshToken("api-key-1");
    withSecret("b".repeat(64));
    expect(openRefreshToken(token)).toBeNull();
  });

  test("rejects tampered and malformed tokens", () => {
    withSecret("a".repeat(64));
    const token = sealRefreshToken("api-key-1");
    const body = Buffer.from(token.slice(5), "base64url");
    body[20] ^= 1;
    expect(openRefreshToken("lfr1." + body.toString("base64url"))).toBeNull();
    expect(openRefreshToken("deadbeef")).toBeNull();
    expect(openRefreshToken("lfr1.")).toBeNull();
    expect(openRefreshToken(undefined)).toBeNull();
  });

  test("rejects a token past its TTL", () => {
    withSecret("a".repeat(64));
    const issued = Date.now();
    const token = sealRefreshToken("api-key-1", issued);
    expect(openRefreshToken(token, issued + REFRESH_TOKEN_TTL_MS - 1000)).not.toBeNull();
    expect(openRefreshToken(token, issued + REFRESH_TOKEN_TTL_MS + 1000)).toBeNull();
  });

  test("two tokens for the same API key are both valid", () => {
    withSecret("a".repeat(64));
    const grok = sealRefreshToken("shared-key");
    const claude = sealRefreshToken("shared-key");
    expect(openRefreshToken(grok)?.apiKey).toBe("shared-key");
    expect(openRefreshToken(claude)?.apiKey).toBe("shared-key");
  });

  test("reuse is allowed only inside the grace window", () => {
    withSecret("a".repeat(64));
    const opened = openRefreshToken(sealRefreshToken("api-key-1"))!;
    const now = Date.now();
    expect(redeemRefreshToken(opened, now)).toBe(true);
    expect(redeemRefreshToken(opened, now + REUSE_GRACE_MS - 1)).toBe(true);
    expect(redeemRefreshToken(opened, now + REUSE_GRACE_MS + 1)).toBe(false);
  });

  test("revoking an API key rejects tokens issued before, not after", () => {
    withSecret("a".repeat(64));
    const now = Date.now();
    const before = sealRefreshToken("api-key-1", now - 1000);
    const other = sealRefreshToken("api-key-2", now - 1000);
    revokeRefreshTokensForApiKey("api-key-1", now);
    const after = sealRefreshToken("api-key-1", now + 1000);
    expect(openRefreshToken(before, now + 2000)).toBeNull();
    expect(openRefreshToken(other, now + 2000)).not.toBeNull();
    expect(openRefreshToken(after, now + 2000)).not.toBeNull();
  });
});
