import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

// Starter prompts (normal profile only; ChatGPT ignores MCP prompts and its
// starters are in the plugin package).

/** Approved wording, pinned by starterPrompts.test.ts. The text is the one message sent when a user picks the prompt. */
export const STARTER_PROMPTS = [
  {
    name: "scan-report-latest",
    title: "Review my latest scan",
    text: "Show my most recent scan report and explain where I perform well and where I don't.",
  },
  {
    name: "gbp-audit",
    title: "Audit my Google Business Profile",
    text: "Audit my Google Business Profile and tell me what is missing or out of date so we can fix it here.",
  },
  {
    name: "competitor-comparison",
    title: "Compare me with my competitors",
    text: "Compare my visibility and reviews with my top competitors.",
  },
  {
    name: "reply-to-reviews",
    title: "Reply to my reviews",
    text: "Show my recent Google reviews that have no reply yet and draft a reply to each, for me to approve before anything is posted.",
  },
  {
    name: "ai-visibility-audit",
    title: "Audit my AI visibility",
    text: "How does my business show up in AI search and AI assistants? Start from my existing reports, and tell me if you recommend a fresh scan.",
  },
] as const;

export function registerStarterPrompts(server: McpServer): void {
  for (const prompt of STARTER_PROMPTS) {
    server.registerPrompt(prompt.name, { title: prompt.title }, () => ({
      messages: [{ role: "user", content: { type: "text", text: prompt.text } }],
    }));
  }
}

