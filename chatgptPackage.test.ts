import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import {
  MCP_URL,
  PLUGIN_NAME,
  USED_VERSIONS,
  stageChatgptPackage,
  stripOutsideChatgpt,
  validateChatgptPackage,
  writeZip,
} from "./scripts/build-chatgpt-plugin.mjs";

const START = "<!-- outside-chatgpt:start -->";
const END = "<!-- outside-chatgpt:end -->";
const MANIFEST = ".codex-plugin/plugin.json";
const MCP_SHA256 = "9c261c5500d921a77a492df51fe52b7e53e7fe00ff87a6b51480cec3bdea1a75";

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lf-chatgpt-package-"));
  temps.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/** A private copy of the two source folders the build reads, so a test can break one. */
function scratchRoot(): string {
  const root = tempDir();
  cpSync("chatgpt", join(root, "chatgpt"), { recursive: true });
  cpSync("plugins/local-falcon/skills", join(root, "plugins/local-falcon/skills"), { recursive: true });
  return root;
}

type Entries = Map<string, Buffer>;
const text = (entries: Entries, name: string) => entries.get(name)!.toString("utf8");
const manifestOf = (entries: Entries) => JSON.parse(text(entries, MANIFEST));
function withManifest(change: (manifest: any) => void): Entries {
  const entries: Entries = stageChatgptPackage();
  const manifest = manifestOf(entries);
  change(manifest);
  entries.set(MANIFEST, Buffer.from(JSON.stringify(manifest, null, 2) + "\n"));
  return entries;
}
function withEntry(name: string, content: string | Buffer | undefined): Entries {
  const entries: Entries = stageChatgptPackage();
  if (content === undefined) entries.delete(name);
  else entries.set(name, Buffer.isBuffer(content) ? content : Buffer.from(content));
  return entries;
}
/** Asserts that the package is refused and that one message matches. */
function refused(entries: Entries, message: RegExp) {
  const problems: string[] = validateChatgptPackage(entries);
  expect(problems.join("\n")).toMatch(message);
}

describe("stripOutsideChatgpt", () => {
  test("stripping removes the block and its markers and nothing else", () => {
    expect(stripOutsideChatgpt(`a\n${START}\nb\n${END}\nc\n`)).toBe("a\nc\n");
    expect(stripOutsideChatgpt(`a\r\n${START}\r\nb\r\n${END}\r\nc\r\n`)).toBe("a\r\nc\r\n");
    expect(stripOutsideChatgpt(`a\n${START}\nb\n${END}\nc\n${START}\nd\n${END}\n`)).toBe("a\nc\n");
    const plain = "---\nname: x\n---\n\nNo markers here.\n";
    expect(stripOutsideChatgpt(plain)).toBe(plain);
    expect(stripOutsideChatgpt("")).toBe("");
  });

  test("an unpaired or nested marker is an error", () => {
    expect(() => stripOutsideChatgpt(`a\n${START}\nb\n`)).toThrow(/no end marker/i);
    expect(() => stripOutsideChatgpt(`a\n${END}\nb\n`)).toThrow(/no start marker/i);
    expect(() => stripOutsideChatgpt(`${START}\na\n${START}\nb\n${END}\n`)).toThrow(/nested|second start/i);
    expect(() => stripOutsideChatgpt(`${START}\na\n${END}\nb\n${END}\n`)).toThrow(/no start marker/i);
  });

  test("a marker that is not on a line of its own is an error, not text that ships", () => {
    expect(() => stripOutsideChatgpt(`a ${START}\nb\n${END}\n`)).toThrow(/own line/i);
    expect(() => stripOutsideChatgpt(`${START}\nb\n${END} trailing\n`)).toThrow(/own line/i);
    expect(() => stripOutsideChatgpt("a\n<!-- outside-chatgpt:begin -->\nb\n")).toThrow(/own line|marker/i);
    expect(() => stripOutsideChatgpt("a\n<!--outside-chatgpt:start-->\nb\n")).toThrow(/own line|marker/i);
  });
});

describe("stageChatgptPackage", () => {
  test("the staged package has the live layout", () => {
    const entries: Entries = stageChatgptPackage();
    const names = [...entries.keys()];
    expect([...new Set(names.map(name => name.split("/")[0]))].sort()).toEqual([".codex-plugin", ".mcp.json", "skills"]);
    for (const name of [MANIFEST, ".mcp.json", "skills/local-falcon/SKILL.md", "skills/local-falcon-mcp/SKILL.md", "skills/local-falcon/local-falcon-ai-logo.svg"]) {
      expect(names).toContain(name);
    }
    for (const name of names) expect(name).not.toContain("\\");
    expect(names.filter(name => /(^|\/)(README\.md|LICENSE|assets)(\/|$)/.test(name))).toEqual([]);
  });

  test("the server file is the approved one, byte for byte", () => {
    const entries: Entries = stageChatgptPackage();
    expect(createHash("sha256").update(entries.get(".mcp.json")!).digest("hex")).toBe(MCP_SHA256);
    expect(entries.get(".mcp.json")!.length).toBe(123);
    expect(JSON.parse(text(entries, ".mcp.json")).mcpServers["local-falcon"].url).toBe(MCP_URL);
  });

  test("the manifest is the committed one, with the approved name and a new version", () => {
    const manifest = manifestOf(stageChatgptPackage());
    expect(manifest).toEqual(JSON.parse(readFileSync("chatgpt/plugin.json", "utf8")));
    expect(manifest.name).toBe(PLUGIN_NAME);
    expect(manifest.version).toBe("1.1.0");
    expect(USED_VERSIONS).toEqual(["1.0.0", "1.0.1"]);
    expect(MCP_URL).toBe("https://mcp.localfalcon.com/mcp");
    expect(PLUGIN_NAME).toBe("app-69baa555a9e88191a108cf53834995c2");
  });

  test("the committed manifest builds with no problems", () => {
    expect(validateChatgptPackage(stageChatgptPackage())).toEqual([]);
  });

  test("text entries are staged with LF line endings whatever the checkout has", () => {
    const root = scratchRoot();
    const skill = join(root, "plugins/local-falcon/skills/local-falcon-mcp/SKILL.md");
    writeFileSync(skill, readFileSync(skill, "utf8").replace(/\r?\n/g, "\r\n"));
    const server = join(root, "chatgpt/mcp.json");
    writeFileSync(server, readFileSync(server, "utf8").replace(/\r?\n/g, "\r\n"));
    const entries: Entries = stageChatgptPackage({ root });
    expect(text(entries, "skills/local-falcon-mcp/SKILL.md")).not.toContain("\r");
    expect(createHash("sha256").update(entries.get(".mcp.json")!).digest("hex")).toBe(MCP_SHA256);
    expect(validateChatgptPackage(entries)).toEqual([]);
  });

  test("the outside-ChatGPT blocks are stripped from the staged skills", () => {
    const entries: Entries = stageChatgptPackage();
    for (const [name, bytes] of entries) expect(bytes.toString("utf8"), name).not.toContain("outside-chatgpt:");
  });

  test("a block with a missing end marker stops the build", () => {
    const root = scratchRoot();
    const skill = join(root, "plugins/local-falcon/skills/local-falcon-mcp/SKILL.md");
    writeFileSync(skill, `${readFileSync(skill, "utf8")}\n${START}\n- On other clients, say they can add credits.\n`);
    expect(() => stageChatgptPackage({ root })).toThrow(/local-falcon-mcp\/SKILL\.md.*no end marker/i);
  });

  test("a block in a reference file stops the build", () => {
    const root = scratchRoot();
    const reference = join(root, "plugins/local-falcon/skills/local-falcon/references/ai-platforms.md");
    writeFileSync(reference, `${readFileSync(reference, "utf8")}\n${START}\n- On other clients, say they can add credits.\n${END}\n`);
    expect(() => stageChatgptPackage({ root })).toThrow(/ai-platforms\.md.*only.*SKILL\.md/i);
  });

  test("a second block in a SKILL.md stops the build", () => {
    const root = scratchRoot();
    const skill = join(root, "plugins/local-falcon/skills/local-falcon/SKILL.md");
    const block = `\n${START}\n- More text for other clients.\n${END}\n`;
    writeFileSync(skill, `${readFileSync(skill, "utf8")}${block}${block}`);
    expect(() => stageChatgptPackage({ root })).toThrow(/local-falcon\/SKILL\.md.*one block/i);
  });

  test("the review file is merged and guarded", () => {
    const dir = tempDir();
    const good = join(dir, "review.json");
    writeFileSync(good, JSON.stringify({ publication: { release_notes: "x" }, review: { positive_test_cases: [] } }));
    const merged = manifestOf(stageChatgptPackage({ reviewFile: good }));
    expect(merged.extensions["com.openai"].publication.release_notes).toBe("x");
    expect(merged.extensions["com.openai"].review).toEqual({ positive_test_cases: [] });
    expect(merged.name).toBe(PLUGIN_NAME);
    expect(validateChatgptPackage(stageChatgptPackage({ reviewFile: good }))).toEqual([]);

    expect(manifestOf(stageChatgptPackage())).not.toHaveProperty("extensions");

    const bad = [
      { review: { test_credentials: { username: "u" } } },
      { review: { cases: [{ reviewer_instructions: "sign in" }] } },
      { publication: { release_notes: "see reviewer_instructions" } },
      { review: {}, secrets: {} },
      { review: "text" },
      [],
    ];
    for (const [index, content] of bad.entries()) {
      const file = join(dir, `bad-${index}.json`);
      writeFileSync(file, JSON.stringify(content));
      expect(() => stageChatgptPackage({ reviewFile: file }), JSON.stringify(content)).toThrow();
    }
    expect(() => stageChatgptPackage({ reviewFile: join(dir, "missing.json") })).toThrow();
  });
});

describe("validateChatgptPackage: each refusal fires", () => {
  test("server file missing or changed", () => {
    refused(withEntry(".mcp.json", undefined), /\.mcp\.json is missing/);
    refused(withEntry(".mcp.json", '{"mcpServers":{"local-falcon":{"type":"http","url":"https://mcp.localfalcon.com"}}}\n'), /server address/i);
    refused(withEntry(".mcp.json", '{"mcpServers":{"a":{"type":"http","url":"https://mcp.localfalcon.com/mcp"},"b":{"type":"http","url":"https://example.com/mcp"}}}\n'), /exactly one server/i);
    refused(withEntry(".mcp.json", "not json"), /\.mcp\.json is not valid JSON/i);
    refused(withManifest(manifest => { manifest.mcpServers = "./mcp.json"; }), /mcpServers.*\.\/\.mcp\.json/);
    refused(withManifest(manifest => { delete manifest.mcpServers; }), /mcpServers.*\.\/\.mcp\.json/);
  });

  test("manifest missing or unreadable", () => {
    refused(withEntry(MANIFEST, undefined), /\.codex-plugin\/plugin\.json is missing/);
    refused(withEntry(MANIFEST, "{"), /plugin\.json is not valid JSON/i);
  });

  test("dead or bad icon", () => {
    refused(withManifest(manifest => { manifest.interface.logo = "./skills/local-falcon/missing.svg"; }), /logo.*names no file/i);
    refused(withManifest(manifest => { manifest.interface.composerIcon = "skills/local-falcon/local-falcon-ai-logo.svg"; }), /composerIcon.*start with "\.\/"/);
    refused(withManifest(manifest => { delete manifest.interface.logo; }), /logo.*start with "\.\/"/);
    const svg = "skills/local-falcon/local-falcon-ai-logo.svg";
    refused(withEntry(svg, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"></svg>\n'), /square/i);
    refused(withEntry(svg, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"></svg>\n'), /square/i);
    refused(withEntry(svg, '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n'), /square/i);
  });

  test("reused or bad version", () => {
    for (const version of USED_VERSIONS) refused(withManifest(manifest => { manifest.version = version; }), /already been used/i);
    for (const version of ["1.1", "v1.1.0", "1.1.0-beta", "", 110]) refused(withManifest(manifest => { manifest.version = version; }), /version.*x\.y\.z/i);
  });

  test("wrong package name", () => {
    refused(withManifest(manifest => { manifest.name = "local-falcon"; }), /name must be app-69baa555a9e88191a108cf53834995c2/);
  });

  test("About text too long", () => {
    refused(withManifest(manifest => { manifest.description = "a".repeat(1025); }), /description.*1,024/);
    refused(withManifest(manifest => { manifest.description = "one\ntwo"; }), /description.*line break/i);
    refused(withManifest(manifest => { manifest.interface.longDescription = "a".repeat(4001); }), /longDescription.*4,000/);
    expect(validateChatgptPackage(withManifest(manifest => { manifest.description = "a".repeat(1024); }))).toEqual([]);
  });

  test("listing limits", () => {
    refused(withManifest(manifest => { manifest.interface.displayName = "a".repeat(31); }), /displayName.*30/);
    refused(withManifest(manifest => { manifest.interface.shortDescription = "a".repeat(31); }), /shortDescription.*30/);
    refused(withManifest(manifest => { manifest.keywords = Array.from({ length: 26 }, (_, i) => `k${i}`); }), /keywords.*25/);
    refused(withManifest(manifest => { manifest.interface.capabilities = Array.from({ length: 21 }, (_, i) => `c${i}`); }), /capabilities.*20/);
    refused(withManifest(manifest => { manifest.interface.capabilities = ["a".repeat(121)]; }), /capabilit.*120/);
    refused(withManifest(manifest => { manifest.interface.defaultPrompt = ["a", "b", "c", "d"]; }), /prompts.*3/);
    refused(withManifest(manifest => { manifest.interface.defaultPrompt = ["a".repeat(129)]; }), /prompt.*128/);
    refused(withManifest(manifest => { manifest.interface.defaultPrompt = ["one\ntwo"]; }), /prompt.*line break/i);
    refused(withManifest(manifest => { manifest.interface.defaultPrompt = ["same", "same"]; }), /prompt.*repeat/i);
  });

  test("path problems", () => {
    refused(withEntry("skills\\x.md", "x\n"), /backslash/i);
    refused(withEntry("/skills/x.md", "x\n"), /leading "\/"/i);
    refused(withEntry("assets/icon.png", Buffer.from([1, 2, 3])), /top-level/i);
    refused(withEntry("README.md", "x\n"), /top-level/i);
  });

  test("forbidden entries", () => {
    refused(withEntry("plugin.json", "{}\n"), /plugin\.json at the root/i);
    refused(withEntry(".app.json", "{}\n"), /\.app\.json/);
    refused(withEntry(".claude-plugin/plugin.json", "{}\n"), /\.claude-plugin/);
    refused(withEntry("skills/local-falcon/Thumbs.db", Buffer.from([0])), /Thumbs\.db/);
    refused(withEntry("skills/local-falcon/desktop.ini", "x\n"), /desktop\.ini/);
    refused(withEntry("skills/.DS_Store", Buffer.from([0])), /\.DS_Store/);
    refused(withEntry("__MACOSX/skills/x", Buffer.from([0])), /__MACOSX/);
  });

  test("marker left in", () => {
    const name = "skills/local-falcon-mcp/SKILL.md";
    refused(withEntry(name, `${text(stageChatgptPackage(), name)}\n${START}\n`), /outside-chatgpt/);
    refused(withEntry("skills/local-falcon/references/ai-platforms.md", `x\n${END}\n`), /outside-chatgpt/);
  });

  test("wording for other clients left in", () => {
    const name = "skills/local-falcon/SKILL.md";
    const clean = text(stageChatgptPackage(), name);
    for (const wording of [
      "tell them they can add credits or change plans in the Local Falcon app",
      "if the account has automatic recharge turned on",
      "a scan can trigger it whenever the balance is below the threshold",
      "they never trigger a recharge",
    ]) {
      refused(withEntry(name, `${clean}\n- ${wording}\n`), /wording that is only for other clients/i);
    }
  });

  test("skill shape", () => {
    const name = "skills/local-falcon-mcp/SKILL.md";
    const clean = text(stageChatgptPackage(), name);
    refused(withEntry(name, clean.replace(/^name: local-falcon-mcp$/m, "name: local-falcon-tools")), /folder.*local-falcon-mcp.*local-falcon-tools/i);
    refused(withEntry(name, clean.replace(/^---\n/, "")), /front matter/i);
    refused(withEntry(name, undefined), /no SKILL\.md/i);
    refused(withEntry(name, clean.replace(/^description: \|\n(?:  .*\n)+/m, `description: ${"a".repeat(1025)}\n`)), /description.*1,024/);
    refused(withEntry(name, clean.replace(/^description: \|\n(?:  .*\n)+/m, "")), /no description/i);
    const longName = "a".repeat(64 - PLUGIN_NAME.length);
    const moved: Entries = stageChatgptPackage();
    moved.set(`skills/${longName}/SKILL.md`, Buffer.from(`---\nname: ${longName}\ndescription: Use when testing.\n---\n\nBody.\n`));
    refused(moved, /64 characters/);
    refused(withEntry("skills/loose.md", "x\n"), /immediate child|skill folder/i);
  });

  test("stray characters", () => {
    const name = "skills/local-falcon/references/ai-platforms.md";
    const clean = text(stageChatgptPackage(), name);
    refused(withEntry(name, clean.replace("\n", "\r\n")), /carriage return/i);
    refused(withEntry(name, `${clean}\u0007`), /control character/i);
    refused(withEntry(name, `${clean}\u2028`), /U\+2028/);
    refused(withEntry(name, `${clean}\u2029`), /U\+2029/);
    refused(withEntry(".mcp.json", text(stageChatgptPackage(), ".mcp.json").replace(/\n/g, "\r\n")), /carriage return/i);
    expect(validateChatgptPackage(withEntry(name, `${clean}\ta tab is fine\n`))).toEqual([]);
  });
});

describe("writeZip", () => {
  /** Reads the central directory of a ZIP written without a ZIP64 extension. */
  function centralDirectory(zip: Buffer) {
    const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    expect(end).toBeGreaterThanOrEqual(0);
    const count = zip.readUInt16LE(end + 10);
    let offset = zip.readUInt32LE(end + 16);
    const records = [];
    for (let i = 0; i < count; i++) {
      expect(zip.readUInt32LE(offset)).toBe(0x02014b50);
      const nameLength = zip.readUInt16LE(offset + 28);
      const extraLength = zip.readUInt16LE(offset + 30);
      const commentLength = zip.readUInt16LE(offset + 32);
      records.push({
        name: zip.subarray(offset + 46, offset + 46 + nameLength).toString("utf8"),
        method: zip.readUInt16LE(offset + 10),
        crc: zip.readUInt32LE(offset + 16),
        compressedSize: zip.readUInt32LE(offset + 20),
        size: zip.readUInt32LE(offset + 24),
        localOffset: zip.readUInt32LE(offset + 42),
      });
      offset += 46 + nameLength + extraLength + commentLength;
    }
    return records;
  }
  function contentOf(zip: Buffer, record: { method: number; compressedSize: number; localOffset: number }): Buffer {
    expect(zip.readUInt32LE(record.localOffset)).toBe(0x04034b50);
    const start = record.localOffset + 30 + zip.readUInt16LE(record.localOffset + 26) + zip.readUInt16LE(record.localOffset + 28);
    const data = zip.subarray(start, start + record.compressedSize);
    return record.method === 0 ? Buffer.from(data) : inflateRawSync(data);
  }

  test("the ZIP lists forward-slash names and round-trips", () => {
    const entries: Entries = stageChatgptPackage();
    const zip: Buffer = writeZip(entries);
    const records = centralDirectory(zip);
    expect(records.map(record => record.name)).toEqual([...entries.keys()]);
    for (const record of records) {
      expect(record.name).not.toContain("\\");
      expect(record.name.endsWith("/")).toBe(false);
      expect(record.name.startsWith("/")).toBe(false);
      const content = contentOf(zip, record);
      expect(content.equals(entries.get(record.name)!), record.name).toBe(true);
      expect(record.size).toBe(content.length);
    }
    const server = records.find(record => record.name === ".mcp.json")!;
    expect(createHash("sha256").update(contentOf(zip, server)).digest("hex")).toBe(MCP_SHA256);
  });

  test("the same entries give the same bytes, and the CRC is the standard one", () => {
    const entries: Entries = stageChatgptPackage();
    expect(writeZip(entries).equals(writeZip(entries))).toBe(true);
    const zip: Buffer = writeZip(new Map([["a.txt", Buffer.from("123456789")]]));
    expect(centralDirectory(zip)[0].crc).toBe(0xcbf43926);
  });

  test("an empty file and a non-ASCII name survive", () => {
    const entries = new Map([["skills/x/empty.md", Buffer.alloc(0)], ["skills/x/café.md", Buffer.from("é\n")]]);
    const zip: Buffer = writeZip(entries);
    const records = centralDirectory(zip);
    expect(records.map(record => record.name)).toEqual(["skills/x/empty.md", "skills/x/café.md"]);
    expect(contentOf(zip, records[0]).length).toBe(0);
    expect(contentOf(zip, records[1]).toString("utf8")).toBe("é\n");
  });
});
