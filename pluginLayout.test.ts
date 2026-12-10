import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const PLUGIN = "plugins/local-falcon";
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

test("the repo holds exactly one plugin, in plugins/local-falcon", () => {
  expect(existsSync(".claude-plugin")).toBe(false);
  expect(existsSync("skills")).toBe(false);
  expect(existsSync(".mcp.json")).toBe(false);
  expect(readdirSync("plugins")).toEqual(["local-falcon"]);
  expect(existsSync(join(PLUGIN, ".claude-plugin/plugin.json"))).toBe(true);
});

test("the manifest carries the approved listing fields", () => {
  const manifest = readJson(join(PLUGIN, ".claude-plugin/plugin.json"));
  expect(manifest.name).toBe("local-falcon");
  expect(manifest.displayName).toBe("Local Falcon");
  expect(manifest.description).toBe("AI visibility, local search intelligence, and Google Business Profile management platform");
  expect(manifest.icon).toBe("./assets/icon.png");
  expect(manifest.privacyPolicyUrl).toMatch(/^https:\/\//);
  expect(manifest.termsOfServiceUrl).toMatch(/^https:\/\//);
  expect(manifest.supportUrl).toBe("https://www.localfalcon.com/support-help/");
  expect(manifest.documentationUrl).toBe("https://docs.localfalcon.com");
  expect(manifest).not.toHaveProperty("category");
  expect(manifest).not.toHaveProperty("mcpServers");
  expect(manifest.version).toBe(readJson("package.json").version);
});

test("the icon is a square PNG between 512 and 2048 pixels and under 2 MB", () => {
  const path = join(PLUGIN, "assets/icon.png");
  const bytes = readFileSync(path);
  expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  expect(width).toBe(height);
  expect(width).toBeGreaterThanOrEqual(512);
  expect(width).toBeLessThanOrEqual(2048);
  expect(statSync(path).size).toBeLessThan(2_000_000);
});

test("the server address matches the connector listing", () => {
  const config = readJson(join(PLUGIN, ".mcp.json"));
  expect(config).toEqual({ mcpServers: { "local-falcon": { type: "http", url: "https://mcp.localfalcon.com" } } });
});

test("each skill folder is named after the skill it declares", () => {
  const folders = readdirSync(join(PLUGIN, "skills"), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  expect(folders.sort()).toEqual(["local-falcon", "local-falcon-mcp"]);
  for (const folder of folders) {
    const skill = readFileSync(join(PLUGIN, "skills", folder, "SKILL.md"), "utf8");
    const declared = skill.match(/^---\r?\nname: ([^\r\n]+)\r?\n/)?.[1];
    expect(declared, folder).toBe(folder);
  }
});

test("the plugin README has a privacy link and at least 40 words", () => {
  const readme = readFileSync(join(PLUGIN, "README.md"), "utf8");
  expect(readme).toContain("https://www.localfalcon.com/privacy-policy");
  const prose = readme.replace(/```[\s\S]*?```/g, " ");
  expect(prose.split(/\s+/).filter(Boolean).length).toBeGreaterThanOrEqual(40);
});

test("the plugin carries the repo's license", () => {
  expect(readFileSync(join(PLUGIN, "LICENSE"), "utf8")).toBe(readFileSync("LICENSE", "utf8"));
});

test("npm ships the plugin folder", () => {
  const files: string[] = readJson("package.json").files;
  expect(files).toContain("plugins");
  for (const old of ["skills", ".mcp.json", ".claude-plugin"]) expect(files).not.toContain(old);
});

test("the npm package names its registry entry", () => {
  // The MCP Registry reads mcpName from the published package and requires it
  // to equal the server name in the registry entry. It is hard to change once
  // a version carrying it is published.
  const pkg = readJson("package.json");
  expect(pkg.mcpName).toBe("com.localfalcon/mcp");
  expect(pkg.name).toBe("@local-falcon/mcp");
});
