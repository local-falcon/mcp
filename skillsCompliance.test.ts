import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stageChatgptPackage, stripOutsideChatgpt } from "./scripts/build-chatgpt-plugin.mjs";

function filesBelow(path: string): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? filesBelow(join(path, entry.name)) : [join(path, entry.name)]);
}

const SKILLS = "plugins/local-falcon/skills";
const MCP_SKILL = `${SKILLS}/local-falcon-mcp`;
const STRATEGY_SKILL = `${SKILLS}/local-falcon`;
const bundles = [MCP_SKILL, STRATEGY_SKILL];

const BLOCK_START = "<!-- outside-chatgpt:start -->";
const BLOCK_END = "<!-- outside-chatgpt:end -->";
// The two bullets the owner approved for clients other than ChatGPT. They sit in one marked
// block per SKILL.md, and the ChatGPT package is built with the block removed.
const OUTSIDE_CHATGPT_BULLETS = [
  "- On other clients, when credits run short or a feature isn't on the user's plan, say so plainly and tell them they can add credits or change plans in the Local Falcon app. Don't push plans the user didn't ask about.",
  "- On other clients, if the account has automatic recharge turned on, a scan can trigger it whenever the balance is below the threshold the user set, whatever the scan costs; when the balance looks low, mention that before running.",
];
const OUTSIDE_CHATGPT_WORDING = /add credits|change plans|automatic recharge|trigger a recharge|trigger it whenever the balance/i;

/** The checks every file ChatGPT reads has to pass: no commerce calls to action, no tool ChatGPT lacks. */
function expectFreeOfCommerceAndUnavailableTools(content: string, file: string) {
  expect(content, file).not.toMatch(/purchase more credits|enable auto[- ]recharge|please upgrade|upgrade (?:your|the) (?:subscription|package|plan)|\/billing\/(?:purchase-credits|auto-recharge)|https?:\/\/[^\s)"<>]*(?:checkout|\/upgrade)|\b(?:37|38) tools\b|\$19\/location/i);
  expect(content, file).not.toMatch(/getLocalFalcon(?:GoogleBusinessLocations|RankingAtCoordinate|KeywordAtCoordinate)/);
  expect(content, file).not.toMatch(/\bgrok\b|Falcon Agent|ORCHESTRATION MODE|GUIDANCE MODE/i);
  expect(content, file).not.toMatch(/(?<![\d.])(?:97|7|32|33|46|92|34\.5)%|16 simultaneous searches|Mapbox.powered|Bing is ChatGPT.s primary|Foursquare.{0,12}critical/i);
}
function expectScopedEntryPoint(content: string) {
  expect(content).toMatch(/^---\r?\nname: [a-z0-9-]+\r?\ndescription: \|\r?\n  Use when /);
  expect(content).toContain("2 existing Local Falcon credits");
  expect(content).toContain("existing-account integration");
  expect(content).toContain("https://www.localfalcon.com/pricing");
}
const skillFiles = () => bundles.flatMap(filesBelow).filter(file => /\.(?:md|json)$/.test(file));
const read = (file: string) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");
/** The skill text entries of the package ChatGPT receives, as [entry name, text]. */
const builtSkillTexts = (): [string, string][] => [...(stageChatgptPackage() as Map<string, Buffer>)]
  .filter(([name]) => name.startsWith("skills/") && /\.(?:md|json|svg)$/.test(name))
  .map(([name, bytes]) => [name, bytes.toString("utf8")]);
describe("ChatGPT skill upload bundles", () => {
  for (const bundle of bundles) {
    test(`${bundle}: every bundled file is free of commerce CTAs and unavailable tools`, () => {
      for (const file of filesBelow(bundle)) {
        expectFreeOfCommerceAndUnavailableTools(readFileSync(file, "utf8"), file);
      }
    });
    test(`${bundle}: entry point is scoped and states existing-credit rules`, () => {
      expectScopedEntryPoint(readFileSync(join(bundle, "SKILL.md"), "utf8"));
    });
  }
  test("tool reference enumerates the entire submitted ChatGPT profile", () => {
    const content = readFileSync(`${STRATEGY_SKILL}/references/mcp-workflows.md`, "utf8");
    const tools = [...content.matchAll(/^\| `([A-Za-z]+)` \|/gm)].map(match => match[1]);
    expect(new Set(tools).size).toBe(60);
    expect(tools).toContain("getLocalFalconGrid");
    expect(tools).toContain("searchForLocalFalconBusinessLocation");
    expect(tools).toContain("updateLocalFalconCampaign");
    const source = readFileSync("server.ts", "utf8");
    const excluded = new Set(["getLocalFalconGoogleBusinessLocations", "getLocalFalconRankingAtCoordinate", "getLocalFalconKeywordAtCoordinate"]);
    const registered = [...source.matchAll(/(?:registerTool\(|registerProfileAppTool\(|server\.tool\(|registerAppTool\(server,)\s*"([A-Za-z]+)",/g)]
      .map(match => match[1]).filter(name => !excluded.has(name));
    expect([...tools].sort()).toEqual(registered.sort());
  });
  test("operational guidance uses existing approval and contextual balances", () => {
    const content = readFileSync(`${MCP_SKILL}/SKILL.md`, "utf8");
    expect(content).toContain("do not require a second confirmation");
    expect(content).toContain("check the available existing-credit balance for context");
    expect(content).not.toMatch(/always confirm with the user|verify sufficient credits/i);
    for (const workflow of ["runLocalFalconScan", "createLocalFalconCampaign", "getLocalFalconReport", "getLocalFalconGuardReport", "getLocalFalconReviewsAnalysisReport", "getLocalFalconGbpProfile"]) {
      expect(content).toContain(workflow);
    }
    for (const file of filesBelow(MCP_SKILL)) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/normal for SABs|expected SAB behavior|Weak rankings near the office are NOT a problem|If SAB with offset pattern: This is likely expected/);
    }
  });
  test("educational bundle supports disconnected use and separates awareness-only platforms", () => {
    const content = readFileSync(`${STRATEGY_SKILL}/SKILL.md`, "utf8");
    expect(content).toMatch(/educational guidance without a connected account/i);
    expect(content).toContain("do not invent account data or metrics");
    expect(content).toContain("rather than assuming a fixed provider hierarchy");
    expect(content).not.toMatch(/small improvements will push/i);
    const metadata = JSON.parse(readFileSync(`${STRATEGY_SKILL}/marketplace.json`, "utf8"));
    expect(metadata.capabilities.ai_platforms_covered).not.toContain("perplexity");
    expect(metadata.capabilities.awareness_only_platforms).toContain("perplexity");
    const reference = readFileSync(`${STRATEGY_SKILL}/references/ai-platforms.md`, "utf8");
    expect(reference).toMatch(/Local Falcon does not currently track Perplexity/i);
  });

  test("the repo copy carries one outside-ChatGPT block in each SKILL.md and nowhere else", () => {
    for (const bundle of bundles) {
      const file = join(bundle, "SKILL.md");
      const lines = read(file).split("\n");
      const starts = lines.flatMap((line, index) => line === BLOCK_START ? [index] : []);
      const ends = lines.flatMap((line, index) => line === BLOCK_END ? [index] : []);
      expect(starts, file).toHaveLength(1);
      expect(ends, file).toHaveLength(1);
      expect(starts[0], file).toBeLessThan(ends[0]);
      expect(lines.filter(line => line.includes("outside-chatgpt:")), file).toHaveLength(2);
      const block = lines.slice(starts[0] + 1, ends[0]);
      expect(block.join("\n"), file).toContain("add credits or change plans");
      expect(block.join("\n"), file).toContain("automatic recharge");
      expect(block, file).toEqual(OUTSIDE_CHATGPT_BULLETS);
    }
    for (const file of bundles.flatMap(filesBelow).filter(file => !file.endsWith("SKILL.md"))) {
      expect(readFileSync(file, "utf8"), file).not.toContain("outside-chatgpt:");
    }
  });
  test("outside the block, no skill file carries the wording meant for other clients", () => {
    for (const file of skillFiles()) {
      expect(stripOutsideChatgpt(read(file)), file).not.toMatch(OUTSIDE_CHATGPT_WORDING);
    }
  });
  test("the built ChatGPT copy has no outside-ChatGPT wording", () => {
    const built = builtSkillTexts();
    expect(built.map(([name]) => name)).toContain("skills/local-falcon-mcp/SKILL.md");
    expect(built.map(([name]) => name)).toContain("skills/local-falcon/SKILL.md");
    for (const [name, content] of built) {
      expect(content, name).not.toContain("outside-chatgpt");
      expect(content, name).not.toMatch(OUTSIDE_CHATGPT_WORDING);
      expect(content, name).not.toMatch(/on other clients/i);
    }
  });
  test("the built ChatGPT copy passes the same commerce and tool checks as the repo copy", () => {
    const built = builtSkillTexts();
    expect(built.length).toBe(bundles.flatMap(filesBelow).length);
    for (const [name, content] of built) expectFreeOfCommerceAndUnavailableTools(content, name);
    for (const skill of ["local-falcon-mcp", "local-falcon"]) {
      expectScopedEntryPoint(built.find(([name]) => name === `skills/${skill}/SKILL.md`)![1]);
    }
  });
  test("the built ChatGPT copy differs from the repo copy only by the marked block", () => {
    const built = new Map(builtSkillTexts());
    for (const bundle of bundles) {
      for (const file of filesBelow(bundle).filter(file => /\.(?:md|json|svg)$/.test(file))) {
        const name = "skills/" + file.replace(/\\/g, "/").slice(SKILLS.length + 1);
        const expected = read(file).split("\n").filter(line => line !== BLOCK_START && line !== BLOCK_END && !OUTSIDE_CHATGPT_BULLETS.includes(line)).join("\n");
        expect(built.get(name), name).toBe(expected);
      }
    }
  });
  test("no skill file uses wording that is only true for ChatGPT, or the old metric name", () => {
    for (const file of skillFiles()) {
      const content = read(file);
      expect(content, file).not.toMatch(/ChatGPT[- ]profile/i);
      expect(content, file).not.toMatch(/ChatGPT (?:tool profile|Tool Reference|skill upload)/i);
      expect(content, file).not.toMatch(/gets the same account tools/);
      expect(content, file).not.toMatch(/Share of AI Visibility/i);
      expect(content, file).not.toMatch(/trendKey/);
      expect(content, file).not.toMatch(/query="/);
      expect(content, file).not.toMatch(/Post without showing|unless the user explicitly asks otherwise/i);
      expect(content, file).not.toMatch(/never trigger a recharge/i);
      expect(content, file).not.toMatch(/if their plan includes it/i);
      expect(content, file).not.toMatch(/no server approval step/i);
      expect(content, file).not.toMatch(/@local-falcon\/skill\b/);
    }
  });
  test("BPS is given with its range", () => {
    expect(read(`${MCP_SKILL}/SKILL.md`)).toMatch(/-10 to \+10/);
    expect(read(`${MCP_SKILL}/references/metrics-interpretation.md`)).toMatch(/-10 to \+10/);
    expect(read(`${STRATEGY_SKILL}/references/metrics-glossary.md`)).toMatch(/-10 to \+10/);
  });
  test("both approval paths and the eight gated operations are described", () => {
    for (const file of [`${MCP_SKILL}/SKILL.md`, `${STRATEGY_SKILL}/SKILL.md`, `${MCP_SKILL}/references/gbp-management.md`, `${STRATEGY_SKILL}/references/mcp-workflows.md`]) {
      const content = read(file);
      expect(content, file).toContain("approval dialog");
      expect(content, file).toContain("`confirmation_required`");
      expect(content, file).toMatch(/never supply a token the user has not approved/i);
      expect(content, file).toMatch(/replacing the whole service list/);
      expect(content, file).toMatch(/setting attributes/);
      expect(content, file).toMatch(/`updateLocalFalconGbpProfile`[^.]*`clear`[^.]*`replace`|`clear`[^.]*`replace`[^.]*`updateLocalFalconGbpProfile`/);
    }
  });
  test("campaigns and anything over 500 credits need the user's go-ahead", () => {
    expect(read(`${MCP_SKILL}/SKILL.md`)).toContain("Before creating or running a campaign, or doing anything that will use more than 500 credits, say what it will use and get the user's go-ahead.");
  });
  test("a not-connected answer is not retried, except while profiles are still importing", () => {
    for (const file of [`${MCP_SKILL}/SKILL.md`, `${MCP_SKILL}/references/gbp-management.md`, `${STRATEGY_SKILL}/references/mcp-workflows.md`]) {
      const content = read(file);
      expect(content, file).toMatch(/still importing/i);
      expect(content, file).toMatch(/the fix the tool(?:'s message)? names/i);
      expect(content, file).toMatch(/(?:scans|Scans)[^.]*reports[^.]*still work/);
    }
  });
  test("the strategy skill's metadata points at this repo and names no package that does not exist", () => {
    const metadata = JSON.parse(readFileSync(`${STRATEGY_SKILL}/marketplace.json`, "utf8"));
    expect(metadata.repository).toBe("https://github.com/local-falcon/mcp");
    expect(metadata.install).not.toHaveProperty("npm");
    expect(metadata.name).toBe("local-falcon");
    // Neither file can carry one right version: they ship in the Claude plugin and in the ChatGPT package.
    expect(metadata).not.toHaveProperty("version");
    const agents = read(`${STRATEGY_SKILL}/AGENTS.md`);
    expect(agents).not.toMatch(/^version:/m);
    expect(agents).not.toMatch(/google my business/i);
  });
  test("the tool skill points to each of its reference files", () => {
    const content = read(`${MCP_SKILL}/SKILL.md`);
    const references = filesBelow(`${MCP_SKILL}/references`).map(file => file.replace(/\\/g, "/").split("/").pop()!);
    expect(references.sort()).toEqual(["analysis-frameworks.md", "gbp-management.md", "intent-routing.md", "metrics-interpretation.md", "platform-differences.md"]);
    for (const reference of references) expect(content).toContain(`references/${reference}`);
  });
});
