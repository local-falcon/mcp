import { describe, expect, test } from "bun:test";
import { platformFor } from "./recorder";
import { deriveRequestSource } from "../requestSource";

// Real client names / User-Agents seen in mcp-analytics sessions (Dec 6, 2026).
describe("platformFor — newer AI apps", () => {
  test("Meta AI initializes as Muse", () => {
    expect(platformFor("Muse", "muse")).toBe("Meta AI");
    expect(platformFor(undefined, "muse")).toBe("Meta AI");
  });

  test("Perplexity initializes as 'mcp' with a Perplexity User-Agent", () => {
    const src = deriveRequestSource({ headers: { "user-agent": "Perplexity-MCP/1.0" }, body: { params: { clientInfo: { name: "mcp" } } } });
    expect(src.value).toBe("perplexity");
    expect(platformFor("mcp", src.value)).toBe("Perplexity");
  });

  test("Grok initializes as 'connectors-manager' with a grok User-Agent", () => {
    const src = deriveRequestSource({ headers: { "user-agent": "grok-connectors-manager/0.1.0" }, body: { params: { clientInfo: { name: "connectors-manager" } } } });
    expect(src.value).toBe("grok");
    expect(platformFor("connectors-manager", src.value)).toBe("Grok");
  });

  test("Gemini and Copilot by name or request source", () => {
    expect(platformFor(undefined, "gemini")).toBe("Gemini");
    expect(platformFor("Microsoft Copilot", undefined)).toBe("Copilot");
  });

  test("existing platforms unchanged", () => {
    expect(platformFor("claude-code", undefined)).toBe("Claude Code");
    expect(platformFor("Anthropic/ClaudeAI", undefined)).toBe("Claude.ai");
    expect(platformFor("openai-mcp (Codex)", undefined)).toBe("Codex");
    expect(platformFor("openai-mcp", undefined)).toBe("ChatGPT");
    expect(platformFor("Cursor", undefined)).toBe("Cursor");
    expect(platformFor("local-falcon-api", undefined)).toBe("Local Falcon API");
    expect(platformFor("museum-bot", "museum-bot")).toBe("Other");
    expect(platformFor("talya-review-stats", "talya-review-stats")).toBe("Other");
  });
});
