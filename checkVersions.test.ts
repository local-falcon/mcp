import { expect, test } from "bun:test";
import { findVersionMismatches } from "./scripts/check-versions.mjs";

const same = { "package.json": "1.4.22", "package-lock.json": "1.4.22", "manifest.json": "1.4.22", "plugins/local-falcon/.claude-plugin/plugin.json": "1.4.22" };

test("matching files and tag pass", () => {
  expect(findVersionMismatches(same, "v1.4.22")).toEqual([]);
});
test("matching files with no tag pass", () => {
  expect(findVersionMismatches(same)).toEqual([]);
});
test("a file that lags is reported by name", () => {
  const out = findVersionMismatches({ ...same, "plugins/local-falcon/.claude-plugin/plugin.json": "1.4.19" });
  expect(out).toHaveLength(1);
  expect(out[0]).toContain("plugins/local-falcon/.claude-plugin/plugin.json");
});
test("a tag for a different version fails", () => {
  expect(findVersionMismatches(same, "v1.4.23")).toHaveLength(1);
});
test("a tag without the v prefix fails", () => {
  expect(findVersionMismatches(same, "1.4.22")).toHaveLength(1);
});
test("a file with no version is reported by name", () => {
  const out = findVersionMismatches({ ...same, "manifest.json": undefined as unknown as string });
  expect(out).toHaveLength(1);
  expect(out[0]).toContain("manifest.json");
});
test("an empty tag fails rather than being skipped", () => {
  expect(findVersionMismatches(same, "")).toHaveLength(1);
});
test("importing the module does not run the CLI", () => {
  // The import at the top of this file would have exited the test process
  // (plugin.json lagging means exit 1) if the CLI ran on import.
  expect(typeof findVersionMismatches).toBe("function");
});
