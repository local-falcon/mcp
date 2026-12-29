import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renameFile } from "./files.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "localfalcon-files-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A rename that fails this many times with a code. */
function failing(times: number, code: string) {
  const tries = { count: 0 };
  const rename = () => { if (tries.count++ < times) throw Object.assign(new Error(code), { code }); };
  return { tries, rename };
}

test.each(["EPERM", "EACCES", "EBUSY"])("%s on Windows is tried again", (code) => {
  const { tries, rename } = failing(2, code);
  renameFile("a", "b", "win32", rename);
  expect(tries.count).toBe(3);
});

test("it is given up after a little over half a second", () => {
  const { tries, rename } = failing(Infinity, "EPERM");
  const started = performance.now();
  expect(() => renameFile("a", "b", "win32", rename)).toThrow("EPERM");
  expect(tries.count).toBe(7);
  expect(performance.now() - started).toBeGreaterThan(500);
});

test.each([["win32", "ENOENT"], ["linux", "EPERM"]] as const)("on %s %s is a failure at once", (platform, code) => {
  const { tries, rename } = failing(Infinity, code);
  expect(() => renameFile("a", "b", platform, rename)).toThrow(code);
  expect(tries.count).toBe(1);
});

test.skipIf(process.platform !== "win32")("a file that another program lets go of in time is replaced", async () => {
  const [from, to] = [join(dir, "new"), join(dir, "old")];
  writeFileSync(from, "new");
  writeFileSync(to, "old");
  const script = "$f = [IO.File]::Open($env:HELD, 'Open', 'Read', 'None'); 'held'; [Threading.Thread]::Sleep(20000)";
  const holder = spawn("powershell.exe", ["-NoProfile", "-Command", script], { env: { ...process.env, HELD: to }, stdio: ["ignore", "pipe", "ignore"] });
  const ended = new Promise((resolve) => holder.on("close", resolve));
  // The holder is ended by the first rename it blocks. If it let go after a set time instead, a slow machine could take longer than the tries last.
  let blocked = 0;
  const rename = (a: string, b: string) => {
    try {
      renameSync(a, b);
    } catch (error) {
      blocked++;
      holder.kill();
      throw error;
    }
  };
  try {
    await new Promise((resolve) => holder.stdout.once("data", resolve));
    renameFile(from, to, process.platform, rename as typeof renameSync);
    expect(blocked).toBeGreaterThan(0);
    expect(readFileSync(to, "utf8")).toBe("new");
  } finally {
    holder.kill();
    await ended;
  }
}, 20_000);
