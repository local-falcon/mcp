#!/usr/bin/env node
// Builds the ChatGPT plugin package from the same skill files the Claude plugin ships.
//
//   node scripts/build-chatgpt-plugin.mjs                        # out/chatgpt-plugin/<name>-<version>.zip
//   node scripts/build-chatgpt-plugin.mjs --review-file <path>   # also merge review material kept outside the repo
//   node scripts/build-chatgpt-plugin.mjs --out <dir>            # write somewhere else
//
// What goes in, and nothing else:
//   .codex-plugin/plugin.json   from chatgpt/plugin.json
//   .mcp.json                   from chatgpt/mcp.json, unchanged
//   skills/**                   from plugins/local-falcon/skills/**, with each
//                               "outside-chatgpt" block removed
//
// Exit code 0 when the ZIP was written, 1 with one line per problem when the
// package was refused (nothing is written), 2 on a usage error. The script
// only builds the file. Uploading it is a separate, manual step.

import { deflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The package name. It is part of the plugin's public address and can never change. */
export const PLUGIN_NAME = "app-69baa555a9e88191a108cf53834995c2";
/** The server address in the published package. A change of address is not supported by an upload. */
export const MCP_URL = "https://mcp.localfalcon.com/mcp";
/** Versions already uploaded. A number cannot be used twice: add each one here once its ZIP is uploaded. */
export const USED_VERSIONS = ["1.0.0", "1.0.1"];

const MCP_FILE_SHA256 = "9c261c5500d921a77a492df51fe52b7e53e7fe00ff87a6b51480cec3bdea1a75";
const MANIFEST_ENTRY = ".codex-plugin/plugin.json";
const MCP_ENTRY = ".mcp.json";
const SKILLS_SOURCE = "plugins/local-falcon/skills";
const TOP_LEVEL = [".codex-plugin", ".mcp.json", "skills"];
const FORBIDDEN_NAMES = ["thumbs.db", "desktop.ini", ".ds_store", "__macosx"];
const REVIEW_KEYS = ["review", "publication"];
const REVIEW_FORBIDDEN = /test_credentials|reviewer_instructions/i;

const MARKER = "outside-chatgpt:";
const START_MARKER = "<!-- outside-chatgpt:start -->";
const END_MARKER = "<!-- outside-chatgpt:end -->";
// The sentences that belong inside a marked block. If one is found in the
// package, a block lost its markers and was not stripped.
const OTHER_CLIENT_WORDING = /add credits|change plans|automatic recharge|trigger a recharge|trigger it whenever the balance/i;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const isText = (name) => /\.(?:md|json|svg)$/i.test(name);
const toLf = (text) => text.replace(/\r\n?/g, "\n");
const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (n) => n.toLocaleString("en-US");

/**
 * Removes each block marked for clients other than ChatGPT, markers included.
 * A marker has to be on a line of its own, written exactly. Anything else that
 * mentions a marker is an error, so a broken block can never be shipped as text.
 * @param {string} text
 * @returns {string}
 */
export function stripOutsideChatgpt(text) {
  if (!text.includes(MARKER)) return text;
  const kept = [];
  let openedOn = 0;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (line === START_MARKER) {
      if (openedOn) throw new Error(`line ${i + 1}: a second start marker before the block opened on line ${openedOn} was closed (blocks cannot be nested)`);
      openedOn = i + 1;
    } else if (line === END_MARKER) {
      if (!openedOn) throw new Error(`line ${i + 1}: an end marker with no start marker before it`);
      openedOn = 0;
    } else if (line.includes(MARKER)) {
      throw new Error(`line ${i + 1}: a marker must be on its own line, written exactly as "${START_MARKER}" or "${END_MARKER}"`);
    } else if (!openedOn) {
      kept.push(lines[i]);
    }
  }
  if (openedOn) throw new Error(`line ${openedOn}: a start marker with no end marker after it`);
  return kept.join("\n");
}

function filesBelow(directory, prefix = "") {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) return filesBelow(join(directory, entry.name), name);
      return entry.isFile() ? [name] : [];
    });
}

function findForbiddenReviewText(value, path = "the file") {
  if (typeof value === "string") return REVIEW_FORBIDDEN.test(value) ? path : undefined;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findForbiddenReviewText(item, `${path}[${index}]`);
      if (found) return found;
    }
  } else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (REVIEW_FORBIDDEN.test(key)) return `${path}.${key}`;
      const found = findForbiddenReviewText(item, `${path}.${key}`);
      if (found) return found;
    }
  }
  return undefined;
}

function readReviewFile(path) {
  let review;
  try {
    review = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`review file ${path}: ${error.message}`);
  }
  if (!isPlainObject(review)) throw new Error(`review file ${path}: must be a JSON object with "review" and/or "publication"`);
  for (const [key, value] of Object.entries(review)) {
    if (!REVIEW_KEYS.includes(key)) throw new Error(`review file ${path}: unknown key "${key}"; only "review" and "publication" are merged`);
    if (!isPlainObject(value)) throw new Error(`review file ${path}: "${key}" must be an object`);
  }
  const found = findForbiddenReviewText(review);
  if (found) {
    throw new Error(`review file ${path}: test_credentials and reviewer_instructions never go in the package (found at ${found}); the reviewer sign-in is entered in the portal`);
  }
  return review;
}

/**
 * Collects the package's files in memory: entry name -> bytes. Text files get
 * LF line endings whatever the checkout has, so a Windows build equals a Linux
 * build. Throws when a skill file's marked block is broken or misplaced.
 * @param {{ root?: string, reviewFile?: string }} [options]  root: the repo to
 *   build from (default: this one). reviewFile: a JSON file shaped
 *   { review?: object, publication?: object }, merged into the manifest under
 *   extensions["com.openai"].
 * @returns {Map<string, Buffer>}
 */
export function stageChatgptPackage(options = {}) {
  const root = options.root ?? REPO_ROOT;
  const entries = new Map();

  let manifestText = toLf(readFileSync(join(root, "chatgpt/plugin.json"), "utf8"));
  if (options.reviewFile !== undefined) {
    const review = readReviewFile(options.reviewFile);
    const manifest = JSON.parse(manifestText);
    const extensions = isPlainObject(manifest.extensions) ? manifest.extensions : {};
    const existing = isPlainObject(extensions["com.openai"]) ? extensions["com.openai"] : {};
    manifest.extensions = { ...extensions, "com.openai": { ...existing, ...review } };
    manifestText = JSON.stringify(manifest, null, 2) + "\n";
  }
  entries.set(MANIFEST_ENTRY, Buffer.from(manifestText, "utf8"));
  entries.set(MCP_ENTRY, Buffer.from(toLf(readFileSync(join(root, "chatgpt/mcp.json"), "utf8")), "utf8"));

  const skillsRoot = join(root, SKILLS_SOURCE);
  for (const file of filesBelow(skillsRoot).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const source = `${SKILLS_SOURCE}/${file}`;
    const bytes = readFileSync(join(skillsRoot, file));
    if (!isText(file)) {
      entries.set(`skills/${file}`, bytes);
      continue;
    }
    const text = toLf(bytes.toString("utf8"));
    let stripped;
    try {
      stripped = stripOutsideChatgpt(text);
    } catch (error) {
      throw new Error(`${source}: ${error.message}`);
    }
    const blocks = text.split("\n").filter((line) => line === START_MARKER).length;
    if (blocks > 0 && !/(?:^|\/)SKILL\.md$/.test(file)) {
      throw new Error(`${source}: a block for other clients is allowed only in a SKILL.md`);
    }
    if (blocks > 1) {
      throw new Error(`${source}: a SKILL.md holds only one block for other clients; found ${blocks}`);
    }
    entries.set(`skills/${file}`, Buffer.from(stripped, "utf8"));
  }
  return entries;
}

/** Reads the fields of a SKILL.md's YAML front matter that the package rules use. */
function readFrontMatter(text) {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  if (!match) return undefined;
  const fields = {};
  const lines = match[1].split("\n");
  for (let i = 0; i < lines.length; i++) {
    const field = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(lines[i]);
    if (!field) continue;
    let value = field[2].trim();
    if (/^[|>][+-]?$/.test(value)) {
      const block = [];
      while (i + 1 < lines.length && (lines[i + 1] === "" || /^[ \t]/.test(lines[i + 1]))) block.push(lines[++i].trim());
      value = block.join(value.startsWith(">") ? " " : "\n").trim();
    } else {
      value = value.replace(/^(["'])(.*)\1$/, "$2");
    }
    fields[field[1]] = value;
  }
  return fields;
}

/** True when an SVG declares a square size of at least 48, by viewBox or by numeric width and height. */
function svgIsSquare(svg) {
  const tag = /<svg\b[^>]*>/i.exec(svg)?.[0];
  if (!tag) return false;
  const attribute = (name) => new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(tag)?.[1];
  const viewBox = attribute("viewBox")?.trim().split(/[\s,]+/).map(Number);
  if (viewBox?.length === 4 && viewBox.every(Number.isFinite) && viewBox[2] === viewBox[3] && viewBox[2] >= 48) return true;
  const numeric = (value) => (value !== undefined && /^\d+(?:\.\d+)?(?:px)?$/.test(value.trim()) ? parseFloat(value) : NaN);
  const width = numeric(attribute("width"));
  const height = numeric(attribute("height"));
  return width === height && width >= 48;
}

function strayCharacter(text) {
  if (text.includes("\r")) return "a carriage return";
  const control = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/.exec(text);
  if (control) return `a control character (U+${control[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")})`;
  if (text.includes("\u2028")) return "U+2028 (line separator)";
  if (text.includes("\u2029")) return "U+2029 (paragraph separator)";
  return undefined;
}

function stringsIn(value) {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (isPlainObject(value)) return Object.values(value).flatMap(stringsIn);
  return [];
}

/**
 * Checks a staged package against the rules an upload has to meet.
 * @param {Map<string, Buffer>} entries
 * @returns {string[]}  one message per problem; empty means buildable
 */
export function validateChatgptPackage(entries) {
  const problems = [];
  const textOf = (name) => entries.get(name).toString("utf8");
  const shown = (value) => (value === undefined ? "nothing" : JSON.stringify(value));

  // Entry names.
  for (const name of entries.keys()) {
    const segments = name.split("/");
    if (name.includes("\\")) problems.push(`${name}: entry names use "/", never a backslash`);
    if (name.startsWith("/")) problems.push(`${name}: entry names must not have a leading "/"`);
    else if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      problems.push(`${name}: entry names must not hold empty, "." or ".." segments`);
    }
    const first = name.startsWith("/") ? segments[1] : segments[0];
    if (name === "plugin.json") problems.push("plugin.json at the root of the package: the only manifest is .codex-plugin/plugin.json");
    else if (!TOP_LEVEL.includes(first)) problems.push(`${name}: the only top-level names are ${TOP_LEVEL.join(", ")}`);
    if (segments.includes(".app.json")) problems.push(`${name}: .app.json is not allowed in the package`);
    if (segments.includes(".claude-plugin")) problems.push(`${name}: nothing from .claude-plugin goes in the package`);
    const junk = segments.find((segment) => FORBIDDEN_NAMES.includes(segment.toLowerCase()));
    if (junk) problems.push(`${name}: ${junk} is not allowed in the package`);
  }

  // The manifest.
  let manifest;
  if (!entries.has(MANIFEST_ENTRY)) {
    problems.push(`${MANIFEST_ENTRY} is missing`);
  } else {
    try {
      manifest = JSON.parse(textOf(MANIFEST_ENTRY));
      if (!isPlainObject(manifest)) throw new Error("it is not an object");
    } catch (error) {
      manifest = undefined;
      problems.push(`${MANIFEST_ENTRY} is not valid JSON: ${error.message}`);
    }
  }

  // The server file.
  if (!entries.has(MCP_ENTRY)) {
    problems.push(`${MCP_ENTRY} is missing: without it the upload is approved as skills only and the tools go offline`);
  } else {
    let servers;
    try {
      servers = Object.values(JSON.parse(textOf(MCP_ENTRY)).mcpServers ?? {});
    } catch (error) {
      problems.push(`${MCP_ENTRY} is not valid JSON: ${error.message}`);
    }
    if (servers && servers.length !== 1) {
      problems.push(`${MCP_ENTRY} must name exactly one server; found ${servers.length}`);
    } else if (servers && servers[0]?.url !== MCP_URL) {
      problems.push(`the server address in ${MCP_ENTRY} must be exactly ${MCP_URL}; found ${shown(servers[0]?.url)}`);
    }
    if (createHash("sha256").update(entries.get(MCP_ENTRY)).digest("hex") !== MCP_FILE_SHA256) {
      problems.push(`${MCP_ENTRY} is not the approved server file, byte for byte (SHA-256 ${MCP_FILE_SHA256})`);
    }
  }

  if (manifest) {
    const ui = isPlainObject(manifest.interface) ? manifest.interface : {};

    if (manifest.mcpServers !== "./.mcp.json") {
      problems.push(`mcpServers in the manifest must be "./.mcp.json"; found ${shown(manifest.mcpServers)}`);
    }
    if (manifest.skills !== "./skills") {
      problems.push(`skills in the manifest must be "./skills"; found ${shown(manifest.skills)}`);
    }
    if (manifest.name !== PLUGIN_NAME) {
      problems.push(`name must be ${PLUGIN_NAME}; found ${shown(manifest.name)}`);
    }
    if (typeof manifest.version !== "string" || !/^\d+\.\d+\.\d+$/.test(manifest.version)) {
      problems.push(`version must be x.y.z; found ${shown(manifest.version)}`);
    } else if (USED_VERSIONS.includes(manifest.version)) {
      problems.push(`version ${manifest.version} has already been used for an upload; choose a new number`);
    }

    // Icons.
    for (const key of ["logo", "composerIcon"]) {
      const path = ui[key];
      if (typeof path !== "string" || !path.startsWith("./")) {
        problems.push(`interface.${key} must start with "./"; found ${shown(path)}`);
      } else if (!entries.has(path.slice(2))) {
        problems.push(`interface.${key} names no file in the package: ${path}`);
      } else if (/\.svg$/i.test(path) && !svgIsSquare(textOf(path.slice(2)))) {
        problems.push(`interface.${key}: ${path} needs a square viewBox, or square numeric width and height, of at least 48`);
      }
    }

    // About text.
    if (typeof manifest.description !== "string" || manifest.description.length === 0) {
      problems.push("description is missing");
    } else {
      if (manifest.description.length > 1024) problems.push(`description is ${count(manifest.description.length)} characters; the limit is 1,024`);
      if (/[\r\n]/.test(manifest.description)) problems.push("description has a line break; it must be one paragraph");
    }
    if (typeof ui.longDescription === "string" && ui.longDescription.length > 4000) {
      problems.push(`interface.longDescription is ${count(ui.longDescription.length)} characters; the limit is 4,000`);
    }

    // Listing limits.
    for (const key of ["displayName", "shortDescription"]) {
      if (typeof ui[key] === "string" && ui[key].length > 30) {
        problems.push(`interface.${key} is ${ui[key].length} characters; the limit is 30`);
      }
    }
    const keywords = Array.isArray(manifest.keywords) ? manifest.keywords : [];
    if (keywords.length > 25) problems.push(`keywords: ${keywords.length} given; the limit is 25`);
    const capabilities = Array.isArray(ui.capabilities) ? ui.capabilities : [];
    if (capabilities.length > 20) problems.push(`interface.capabilities: ${capabilities.length} given; the limit is 20`);
    for (const capability of capabilities) {
      if (String(capability).length > 120) problems.push(`interface.capabilities: one capability is ${String(capability).length} characters; the limit is 120`);
      if (/[\r\n]/.test(String(capability))) problems.push("interface.capabilities: a capability has a line break; each must be one line");
    }
    const prompts = Array.isArray(ui.defaultPrompt) ? ui.defaultPrompt : [];
    if (prompts.length > 3) problems.push(`interface.defaultPrompt: ${prompts.length} prompts given; the limit is 3`);
    for (const prompt of prompts) {
      if (String(prompt).length > 128) problems.push(`interface.defaultPrompt: a prompt is ${String(prompt).length} characters; the limit is 128`);
      if (/[\r\n]/.test(String(prompt))) problems.push("interface.defaultPrompt: a prompt has a line break; each must be one line");
    }
    if (new Set(prompts).size !== prompts.length) problems.push("interface.defaultPrompt: a prompt is repeated");

    // Listing text decoded from the manifest (a character can hide behind a JSON escape).
    const strayInListing = stringsIn(manifest).map((value) => strayCharacter(value.replace(/\n/g, " "))).find(Boolean);
    if (strayInListing) problems.push(`${MANIFEST_ENTRY}: a listing text holds ${strayInListing}`);
  }

  // Text entries.
  for (const [name, bytes] of entries) {
    if (!isText(name)) continue;
    const text = bytes.toString("utf8");
    if (text.includes(MARKER)) problems.push(`${name}: an outside-chatgpt marker was left in`);
    const stray = strayCharacter(text);
    if (stray) problems.push(`${name}: holds ${stray}`);
    if (name.startsWith("skills/")) {
      const wording = OTHER_CLIENT_WORDING.exec(text);
      if (wording) problems.push(`${name}: holds wording that is only for other clients ("${wording[0]}")`);
    }
  }

  // Skills.
  const skillFolders = new Set();
  for (const name of entries.keys()) {
    if (!name.startsWith("skills/")) continue;
    const segments = name.split("/");
    if (segments.length < 3) problems.push(`${name}: a file under skills/ must sit in a skill folder that is an immediate child of skills/`);
    else skillFolders.add(segments[1]);
  }
  if (skillFolders.size === 0) problems.push("the package holds no skill; at least one is required");
  for (const folder of skillFolders) {
    const skillFile = `skills/${folder}/SKILL.md`;
    if (folder.startsWith(".")) problems.push(`skills/${folder}: a skill folder name must not begin with "."`);
    if (!entries.has(skillFile)) {
      problems.push(`skills/${folder}: no SKILL.md`);
      continue;
    }
    const fields = readFrontMatter(textOf(skillFile));
    if (!fields) {
      problems.push(`${skillFile}: must start with YAML front matter between --- lines`);
      continue;
    }
    if (fields.name !== folder) {
      problems.push(`skills/${folder}: the folder is named ${folder} but its SKILL.md declares the name ${shown(fields.name)}`);
    }
    if (!fields.description) {
      problems.push(`${skillFile}: no description in the front matter`);
    } else if (fields.description.length > 1024) {
      problems.push(`${skillFile}: the skill description is ${count(fields.description.length)} characters; the limit is 1,024`);
    }
    const identity = `${PLUGIN_NAME}:${fields.name ?? folder}`;
    if (identity.length > 64) {
      problems.push(`${skillFile}: ${identity} is ${identity.length} characters; plugin-name:skill-name must be 64 characters or fewer`);
    }
  }

  return problems;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Writes a ZIP archive: one deflated file per entry, in the map's order, with
 * forward-slash names, no directory entries and a fixed 1980-01-01 timestamp,
 * so the same entries always give the same bytes.
 * @param {Map<string, Buffer>} entries
 * @returns {Buffer}
 */
export function writeZip(entries) {
  const UTF8_NAMES = 0x0800;
  const DEFLATE = 8;
  const DOS_TIME = 0;
  const DOS_DATE = (1 << 5) | 1; // 1980-01-01
  const local = [];
  const central = [];
  let offset = 0;

  for (const [name, content] of entries) {
    const nameBytes = Buffer.from(name, "utf8");
    const data = deflateRawSync(content, { level: 9 });
    const crc = crc32(content);

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(UTF8_NAMES, 6);
    header.writeUInt16LE(DEFLATE, 8);
    header.writeUInt16LE(DOS_TIME, 10);
    header.writeUInt16LE(DOS_DATE, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(content.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28); // extra field length
    local.push(header, nameBytes, data);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4); // version made by
    record.writeUInt16LE(20, 6); // version needed
    record.writeUInt16LE(UTF8_NAMES, 8);
    record.writeUInt16LE(DEFLATE, 10);
    record.writeUInt16LE(DOS_TIME, 12);
    record.writeUInt16LE(DOS_DATE, 14);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(data.length, 20);
    record.writeUInt32LE(content.length, 24);
    record.writeUInt16LE(nameBytes.length, 28);
    // extra length, comment length, disk number, internal and external attributes stay 0
    record.writeUInt32LE(offset, 42);
    central.push(record, nameBytes);

    offset += header.length + nameBytes.length + data.length;
  }

  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.size, 8);
  end.writeUInt16LE(entries.size, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBytes, end]);
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (flag !== "--review-file" && flag !== "--out") throw new Error(`unknown argument: ${arg}`);
    const value = inline ?? argv[++i];
    if (!value) throw new Error(`${flag} needs a value`);
    options[flag === "--out" ? "out" : "reviewFile"] = value;
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`build-chatgpt-plugin: ${error.message}`);
    console.error("usage: node scripts/build-chatgpt-plugin.mjs [--review-file <path>] [--out <dir>]");
    process.exit(2);
  }

  let entries;
  try {
    entries = stageChatgptPackage({ reviewFile: options.reviewFile });
  } catch (error) {
    console.error(`Not built: ${error.message}`);
    process.exit(1);
  }
  const problems = validateChatgptPackage(entries);
  if (problems.length > 0) {
    console.error(`Not built: ${problems.length} problem${problems.length === 1 ? "" : "s"}.`);
    for (const problem of problems) console.error(`- ${problem}`);
    process.exit(1);
  }

  const { version } = JSON.parse(entries.get(MANIFEST_ENTRY).toString("utf8"));
  const outDir = resolve(options.out ?? join(REPO_ROOT, "out/chatgpt-plugin"));
  const zipPath = join(outDir, `${PLUGIN_NAME}-${version}.zip`);
  const zip = writeZip(entries);
  const listing = [...entries].map(([name, bytes]) => `${String(bytes.length).padStart(7)}  ${name}`).join("\n");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(zipPath, zip);
  writeFileSync(join(outDir, "entries.txt"), listing + "\n");

  console.log(listing);
  console.log("");
  console.log(`Package ${PLUGIN_NAME}, version ${version}: ${entries.size} entries, no problems.`);
  console.log(options.reviewFile ? `Review material merged from ${options.reviewFile}.` : "No review material merged (no --review-file).");
  console.log(`Wrote ${zipPath} (${count(zip.length)} bytes).`);
}

// Run the CLI only when this file is the entry point, so a test can import the
// functions without building anything.
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) main();
