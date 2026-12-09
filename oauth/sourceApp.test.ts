import { describe, expect, test } from "bun:test";
import { SOURCE_APPS, sourceAppForRedirectUri } from "./sourceApp";
import { generateAuthorizationUrl } from "./oauthClient";

// source_app is stored on customer accounts by LF.app, which drops any value
// outside its own allowlist. These pin the redirect hosts we actually see
// (built-in allowlist + ADDITIONAL_TRUSTED_REDIRECT_* on Render) to labels.

describe("sourceAppForRedirectUri", () => {
  const cases: Array<[string, string]> = [
    ["https://chatgpt.com/connector_platform_oauth_redirect", "chatgpt"],
    ["https://chatgpt.com/connector/oauth/OMdpicn9clFI", "chatgpt"],
    ["https://platform.openai.com/apps-manage/oauth", "chatgpt"],
    ["https://claude.ai/api/mcp/auth_callback", "claude"],
    ["https://claude.com/cb", "claude"],
    ["https://agent.meta.ai/api/hatch/oauth/callback", "meta_ai"],
    ["https://muse.ai/api/hatch/oauth/callback", "muse"],
    ["https://platform.muse.ai/oauth/credential-test/callback", "muse"],
    ["https://vertexaisearch.cloud.google.com/oauth-redirect", "gemini_enterprise"],
    ["https://gemini.google.com/cb", "gemini"],
    ["https://www.perplexity.ai/cb", "perplexity"],
    ["https://copilot.microsoft.com/cb", "copilot"],
    ["https://copilotstudio.microsoft.com/cb", "copilot"],
    ["https://grok.com/cb", "grok"],
    ["https://cursor.com/cb", "cursor"],
    ["https://vscode.dev/redirect", "vscode"],
    ["https://insiders.vscode.dev/redirect", "vscode"],
    ["https://chat.mistral.ai/cb", "mistral"],
    ["https://app.stackmint.ai/api/oauth/mcp/abc/callback", "stackmint"],
    ["https://api.viktor.com/api/mcp/callback", "viktor"],
    ["https://auth.mcp-prod.ai.coxautoinc.com/oauth/v2/upstream/callback", "coxauto"],
    ["http://localhost:33418/cb", "local"],
    ["http://127.0.0.1:9000/cb", "local"],
    ["http://[::1]:9000/cb", "local"],
    ["https://mcp.localfalcon.com/oauth/callback", "localfalcon"],
    ["https://example.com/cb", "other"],
    ["not a url", "other"],
  ];

  for (const [uri, want] of cases) {
    test(`${uri} -> ${want}`, () => {
      expect(sourceAppForRedirectUri(uri)).toBe(want);
    });
  }

  test("undefined -> other", () => {
    expect(sourceAppForRedirectUri(undefined)).toBe("other");
  });

  // Microsoft 365 Copilot signs in through Teams' redirect endpoint.
  test("a Teams redirect host is labelled copilot", () => {
    const uri = "https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect";
    expect(sourceAppForRedirectUri(uri)).toBe("copilot");
    expect(SOURCE_APPS as readonly string[]).toContain(sourceAppForRedirectUri(uri));
    expect(sourceAppForRedirectUri("https://teams.microsoft.com.evil.com/cb")).toBe("other");
  });

  test("lookalike hosts are not matched", () => {
    expect(sourceAppForRedirectUri("https://notmeta.ai/cb")).toBe("other");
    expect(sourceAppForRedirectUri("https://meta.ai.evil.com/cb")).toBe("other");
    expect(sourceAppForRedirectUri("https://evilchatgpt.com/cb")).toBe("other");
  });

  test("every label is in the allowlist LF.app accepts", () => {
    for (const [uri] of cases) {
      expect(SOURCE_APPS as readonly string[]).toContain(sourceAppForRedirectUri(uri));
    }
  });
});

describe("generateAuthorizationUrl", () => {
  test("adds source_app when given", () => {
    const url = new URL(
      generateAuthorizationUrl("https://mcp.localfalcon.com/oauth/callback", "s1", {
        codeChallenge: "c",
        sourceApp: "meta_ai",
      })
    );
    expect(url.searchParams.get("source_app")).toBe("meta_ai");
    expect(url.searchParams.get("state")).toBe("s1");
  });

  test("omits source_app when not given", () => {
    const url = new URL(generateAuthorizationUrl("https://mcp.localfalcon.com/oauth/callback", "s1"));
    expect(url.searchParams.has("source_app")).toBe(false);
  });
});
