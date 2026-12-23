import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteApiKey, getApiKey, parseKey, saveApiKey } from "./config.js";
import { testIo } from "./testIo.js";

const KEY = "test-only-key";
const onUnix = process.platform !== "win32";

let home: string;
let folder: string;
let file: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "localfalcon-home-"));
  folder = join(home, ".localfalcon");
  file = join(folder, "config.json");
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const io = (env: Record<string, string> = {}) => testIo({ home, env }).io;
function failure(fn: () => unknown): { message: string; exit: number } {
  try {
    fn();
  } catch (error) {
    return error as { message: string; exit: number };
  }
  throw new Error("expected a failure");
}

describe("the stored key", () => {
  test("is saved, read back and deleted", () => {
    saveApiKey(io(), KEY);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ apiKey: KEY });
    expect(readdirSync(folder)).toEqual(["config.json"]);
    expect(getApiKey(io())).toEqual({ key: KEY, from: "file" });
    expect(deleteApiKey(io())).toBe(true);
    expect(deleteApiKey(io())).toBe(false);
    expect(failure(() => getApiKey(io()))).toMatchObject({ exit: 3 });
  });

  test("replaces an earlier one", () => {
    saveApiKey(io(), "test-older-key");
    saveApiKey(io(), KEY);
    expect(getApiKey(io()).key).toBe(KEY);
  });

  test.skipIf(!onUnix)("is private to the user, even over an older file that was not", () => {
    mkdirSync(folder);
    writeFileSync(file, "{}");
    chmodSync(folder, 0o755);
    chmodSync(file, 0o644);
    saveApiKey(io(), KEY);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("a failed save names the file and leaves nothing behind", () => {
    mkdirSync(join(file, "in-the-way"), { recursive: true });
    const { message, exit } = failure(() => saveApiKey(io(), KEY));
    expect(exit).toBe(1);
    expect(message).toContain(file);
    expect(message.includes(KEY)).toBe(false);
    expect(readdirSync(folder)).toEqual(["config.json"]);
  });

  test.each([
    ["cut short", `{"apiKey":"${KEY}`],
    ["without a key", `{"other":"${KEY}"}`],
    ["null", "null"],
    ["with a key that is not text", `{"apiKey":["${KEY}"]}`],
    ["with a key on two lines", `{"apiKey":"${KEY}\\nx"}`],
  ])("a file %s counts as not signed in", (_name, text) => {
    mkdirSync(folder);
    writeFileSync(file, text);
    const { message, exit } = failure(() => getApiKey(io()));
    expect(exit).toBe(3);
    expect(message).toContain(file);
    expect(message.includes(KEY)).toBe(false);
  });
});

describe("LOCAL_FALCON_API_KEY", () => {
  test("wins over the file", () => {
    saveApiKey(io(), "test-stored-key");
    expect(getApiKey(io({ LOCAL_FALCON_API_KEY: ` ${KEY}\n` }))).toEqual({ key: KEY, from: "environment" });
  });

  test.each([[""], ["  \n"]])("%p is ignored", (value) => {
    saveApiKey(io(), KEY);
    expect(getApiKey(io({ LOCAL_FALCON_API_KEY: value })).from).toBe("file");
  });

  test("is checked, and not shown when it is not valid", () => {
    const { message, exit } = failure(() => getApiKey(io({ LOCAL_FALCON_API_KEY: `${KEY} two` })));
    expect(exit).toBe(3);
    expect(message).toContain("LOCAL_FALCON_API_KEY");
    expect(message.includes(KEY)).toBe(false);
  });
});

test("a key is trimmed and must be one run of printable characters", () => {
  expect(parseKey(" test-trimmed-key\r\n")).toBe("test-trimmed-key");
  for (const bad of ["", "  ", "ab\ncd", "a b", "clé", "a\u0000"]) expect(parseKey(bad)).toBeUndefined();
});
