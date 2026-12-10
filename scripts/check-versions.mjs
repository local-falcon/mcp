#!/usr/bin/env node
// Checks that every file carrying the package version agrees, and optionally
// that a release tag is exactly "v" + that version.
//
//   node scripts/check-versions.mjs              # version files only
//   node scripts/check-versions.mjs --tag v1.2.3 # also check a release tag
//
// Exit code 0 when everything agrees, 1 with one line per mismatch, 2 on a
// usage error. Run by CI on every pull request and by the release workflow
// before anything is published.

import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REFERENCE = "package.json";

/**
 * @param {Record<string, string>} versions  label (normally a file path) -> version found there
 * @param {string} [tag]  release tag to check; omit to check the files only
 * @returns {string[]}  one message per mismatch; empty means all good
 */
export function findVersionMismatches(versions, tag) {
  const mismatches = [];
  const entries = Object.entries(versions);
  const isVersion = (value) => typeof value === "string" && value.length > 0;

  const expected = isVersion(versions[REFERENCE])
    ? versions[REFERENCE]
    : entries.map(([, value]) => value).find(isVersion);
  const expectedFrom = isVersion(versions[REFERENCE]) ? REFERENCE : "the other files";

  for (const [label, value] of entries) {
    if (!isVersion(value)) {
      mismatches.push(`${label}: no version found`);
    } else if (value !== expected) {
      mismatches.push(`${label}: version ${value} does not match ${expected} (${expectedFrom})`);
    }
  }

  if (tag !== undefined) {
    if (!isVersion(expected)) {
      mismatches.push(`tag ${JSON.stringify(tag)}: no version to compare it with`);
    } else if (tag !== `v${expected}`) {
      mismatches.push(`tag ${JSON.stringify(tag)} does not match version ${expected}: expected "v${expected}"`);
    }
  }

  return mismatches;
}

/** Reads the version out of each file that carries one. */
export function readVersions(root) {
  const read = (file) => JSON.parse(readFileSync(join(root, file), "utf8"));
  const lock = read("package-lock.json");
  return {
    "package.json": read("package.json").version,
    "package-lock.json": lock.version,
    'package-lock.json packages[""]': lock.packages?.[""]?.version,
    "manifest.json": read("manifest.json").version,
    "plugins/local-falcon/.claude-plugin/plugin.json": read("plugins/local-falcon/.claude-plugin/plugin.json").version,
  };
}

function parseArgs(argv) {
  let tag;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tag") {
      if (i + 1 >= argv.length) throw new Error("--tag needs a value, for example --tag v1.2.3");
      tag = argv[++i];
    } else if (arg.startsWith("--tag=")) {
      tag = arg.slice("--tag=".length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { tag };
}

function main() {
  let tag;
  try {
    ({ tag } = parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`check-versions: ${error.message}`);
    console.error("usage: node scripts/check-versions.mjs [--tag vX.Y.Z]");
    process.exit(2);
  }

  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const versions = readVersions(root);
  const mismatches = findVersionMismatches(versions, tag);

  if (mismatches.length > 0) {
    for (const line of mismatches) console.error(line);
    process.exit(1);
  }
  const checked = tag === undefined ? "" : ` and tag ${tag}`;
  console.log(`Versions agree: ${versions[REFERENCE]} in ${Object.keys(versions).length} places${checked}.`);
}

// Run the CLI only when this file is the entry point, so importing
// findVersionMismatches (from a test, say) has no side effects.
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) main();
