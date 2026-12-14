import fs from "fs";
import path from "path";
import { z } from "zod";
import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

// Starter prompts, the skill files as resources, and widget addresses that are
// served but not listed. Registered on the normal profile only (prompts and
// skills); ChatGPT ignores MCP prompts and gets the skills from its package.

/** Approved wording (David, 2026-12-14). The text is what is sent when a user picks the prompt. */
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

export const BUSINESS_ARGUMENT_DESCRIPTION =
  "Optional. Which business: a name or Place ID. Leave empty to choose from the saved locations.";

/** The message a prompt sends. A business named in the form is added on its own line. */
export function starterPromptText(text: string, business?: string): string {
  const named = business?.trim();
  return named ? `${text}\n\nBusiness: ${named}` : text;
}

// One shared schema object for every session: never build it from session state.
const businessArgs = { business: z.string().optional().describe(BUSINESS_ARGUMENT_DESCRIPTION) };

export function registerStarterPrompts(server: McpServer): void {
  for (const prompt of STARTER_PROMPTS) {
    server.registerPrompt(prompt.name, { title: prompt.title, argsSchema: businessArgs }, ({ business }) => ({
      messages: [{ role: "user", content: { type: "text", text: starterPromptText(prompt.text, business) } }],
    }));
  }
}

// ── Skill files ─────────────────────────────────────────────────────────────
// The markdown files of the two skills in plugins/local-falcon/skills, served
// unchanged at localfalcon://skills/<skill>/<file>. No tool or instruction
// points the model at them: they are there for a client or user to open.

export const SKILL_URI_PREFIX = "localfalcon://skills/";
const SKILL_DIR_CANDIDATES = ["plugins/local-falcon/skills", "../plugins/local-falcon/skills"];
const skillFilesByBase = new Map<string, { dir: string; files: string[] } | null>();

/** The skills folder and its markdown files (paths with forward slashes), found once per process. */
export function findSkillFiles(baseDir: string): { dir: string; files: string[] } | null {
  if (skillFilesByBase.has(baseDir)) return skillFilesByBase.get(baseDir)!;
  let found: { dir: string; files: string[] } | null = null;
  for (const candidate of SKILL_DIR_CANDIDATES) {
    const dir = path.resolve(baseDir, candidate);
    if (!fs.existsSync(dir)) continue;
    const files: string[] = [];
    const walk = (relative: string) => {
      for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(child);
        else if (entry.isFile() && entry.name.endsWith(".md")) files.push(child);
      }
    };
    walk("");
    found = { dir, files: files.sort() };
    break;
  }
  skillFilesByBase.set(baseDir, found);
  return found;
}

export function registerSkillResources(server: McpServer, baseDir: string): void {
  const skills = findSkillFiles(baseDir);
  if (!skills) return; // A package without the skills folder simply lists none.
  for (const file of skills.files) {
    const uri = `${SKILL_URI_PREFIX}${file}`;
    server.registerResource(`skill:${file}`, uri, { title: `Local Falcon skill: ${file}`, mimeType: "text/markdown" }, async () => ({
      contents: [{ uri, mimeType: "text/markdown", text: fs.readFileSync(path.join(skills.dir, ...file.split("/")), "utf-8") }],
    }));
  }
}

// ── Widget addresses served but not listed ──────────────────────────────────
// A template with no variables matches exactly one address. Templates are not
// part of resources/list, so the widget appears there once.
export function registerUnlistedWidget(
  server: McpServer,
  name: string,
  uri: string,
  read: () => Promise<{ contents: Array<Record<string, unknown> & { uri: string }> }>,
): void {
  server.registerResource(name, new ResourceTemplate(uri, { list: undefined }), { mimeType: "text/html;profile=mcp-app" }, async () => (await read()) as any);
}
