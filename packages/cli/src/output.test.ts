import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx, Io } from "./commands.js";
import { colorFor, emit, guardOutput, safeText, toCsv } from "./output.js";
import { testIo } from "./testIo.js";

const windows = process.platform === "win32";

/** Windows lets only some accounts make symbolic links. */
function canLink(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "localfalcon-"));
  try {
    symlinkSync(join(dir, "a"), join(dir, "b"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function ctx(opts: Ctx["opts"] = {}, over: Partial<Io> = {}) {
  const { io, written } = testIo(over);
  return { ctx: { args: [], opts, io } as Ctx, written };
}

const rows = [{ name: "Joe's\u001b[31m\nPizza", rank: 2 }, { name: "Bo", rank: null }];
const view = { rows, columns: ["name", "rank"] };

test("safeText drops control and direction characters", () => {
  expect(safeText("a\u001b[2Jb\u009bc\u202ed\u0007")).toBe("a[2Jbcd");
  expect(safeText("a\tb\nc\r\u007f\u2066d\u2069")).toBe("a\tb\ncd");
  expect(safeText("a\u061cb\u200ec\u200fd")).toBe("abcd");
});

describe("toCsv", () => {
  test("guards strings a spreadsheet would run", () => {
    expect(toCsv([{ n: "=HYPERLINK(1)" }], ["n"])).toBe("n\r\n'=HYPERLINK(1)\r\n");
    for (const start of ["+", "-", "@", "\t"]) expect(toCsv([{ n: `${start}x` }], ["n"])).toBe(`n\r\n'${start}x\r\n`);
    // What would hide the start of a formula is taken out first.
    for (const hidden of ["\r", "\u0000", "\u202e"]) expect(toCsv([{ n: `${hidden}=x` }], ["n"])).toBe("n\r\n'=x\r\n");
  });
  test("quotes commas and quotes", () => {
    expect(toCsv([{ n: 'a,"b"' }], ["n"])).toBe('n\r\n"a,""b"""\r\n');
  });
  test("leaves real numbers alone", () => {
    expect(toCsv([{ n: -73.98 }], ["n"])).toBe("n\r\n-73.98\r\n");
  });
});

describe("emit", () => {
  test("writes JSON when stdout is not a terminal, escaping what safeText drops", async () => {
    const data = { name: "a\u001b\u007f\u009b\u202e\u061c\u200e\u200fb" };
    const c = ctx();
    await emit(c.ctx, data, view);
    expect(JSON.parse(c.written.stdout)).toEqual(data);
    expect(c.written.stdout).not.toMatch(/[\u001b\u007f\u009b\u202e\u061c\u200e\u200f]/);
  });

  test("writes a table in a terminal", async () => {
    const c = ctx({}, { stdoutTty: true });
    await emit(c.ctx, rows, view);
    expect(c.written.stdout).toBe("name             rank\nJoe's[31m Pizza  2\nBo\n");
  });

  test("CSV has no control or reordering characters, in a file or pipe either", async () => {
    const given = [{ "na\u202eme": "a\u001b[2Jb\u202ec\r\nd\u009b" }];
    for (const over of [{}, { stdoutTty: true }]) {
      const c = ctx({ format: "csv" }, over);
      await emit(c.ctx, given, { rows: given, columns: ["na\u202eme"] });
      expect(c.written.stdout).toBe('name\r\n"a[2Jbc\nd"\r\n');
    }
  });

  test("a table in a window cuts long text, shorter in a narrow one, and nothing else", async () => {
    const long = "x".repeat(200);
    const link = `https://example.com/${"y".repeat(100)}`;
    const shown = async (opts: Ctx["opts"], over: Partial<Io>) => {
      const c = ctx(opts, over);
      const given = [{ text: long, id: "ChIJexample123abc4567890123", link }];
      await emit(c.ctx, given, { rows: given, columns: ["text", "id", "link"], text: ["text"] });
      return c.written.stdout;
    };
    const cut = (length: number) => new RegExp(`^x{${length - 1}}…  ChIJexample123abc4567890123  ${link}$`, "m");
    for (const [columns, length] of [[200, 60], [undefined, 60], [0, 60], [100, 50], [40, 30]] as const) {
      expect(await shown({}, { stdoutTty: true, columns })).toMatch(cut(length));
    }
    expect(await shown({ format: "table" }, { columns: 80 })).toContain(long);
    expect(await shown({ format: "csv" }, { stdoutTty: true, columns: 80 })).toContain(long);
  });

  test("a table lines up when some characters are two columns wide", async () => {
    const given = [{ a: "日本", b: "1" }, { a: "abcde", b: "2" }];
    const c = ctx({}, { stdoutTty: true });
    await emit(c.ctx, given, { rows: given, columns: ["a", "b"] });
    expect(c.written.stdout).toBe("a      b\n日本   1\nabcde  2\n");
  });

  test("JSON writes characters that nothing shows as escapes", async () => {
    const hidden = [..."do this"].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
    const data = { comment: `Nice.${hidden}\u{e0000}\u{e007f} 🎉 \u{e0100}` };
    const c = ctx();
    await emit(c.ctx, data);
    expect(JSON.parse(c.written.stdout)).toEqual(data);
    expect(c.written.stdout).not.toMatch(/[\u{e0000}-\u{e007f}]/u);
    expect(c.written.stdout).toContain("\\udb40\\udc64");
    expect(c.written.stdout).toContain("🎉");
  });

  test("--json and --format win over the terminal check", async () => {
    const json = ctx({ json: true }, { stdoutTty: true });
    await emit(json.ctx, rows, view);
    expect(JSON.parse(json.written.stdout)).toEqual(rows);
    const csv = ctx({ format: "csv" }, { stdoutTty: true });
    await emit(csv.ctx, rows, view);
    expect(csv.written.stdout).not.toContain("\u001b");
    const table = ctx({ format: "table" });
    await emit(table.ctx, rows, view);
    expect(table.written.stdout).toStartWith("name ");
  });

  test("data that is not a list prints as JSON in a terminal", async () => {
    const c = ctx({}, { stdoutTty: true });
    await emit(c.ctx, { a: 1 });
    expect(JSON.parse(c.written.stdout)).toEqual({ a: 1 });
  });

  // run() refuses CSV for a command that does not list, so this is a list command that gave no list.
  test("a result that cannot be written as CSV is printed as JSON", async () => {
    const c = ctx({ format: "csv" });
    await expect(emit(c.ctx, { a: 1 })).rejects.toMatchObject({ exit: 1 });
    expect(JSON.parse(c.written.stdout)).toEqual({ a: 1 });
    const failure = await emit(ctx({ format: "csv" }).ctx, {}).catch((error) => error.message);
    expect(failure).toContain("CSV");
    expect(failure).not.toMatch(/again|retry|re-?run/i);
  });

  describe("--out", () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "localfalcon-")); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    test("replaces an existing file and leaves stdout empty", async () => {
      const out = join(dir, "x.json");
      writeFileSync(out, "old");
      const c = ctx({ out }, { stdoutTty: true });
      await emit(c.ctx, { a: 1 });
      expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ a: 1 });
      expect(readdirSync(dir)).toEqual(["x.json"]);
      expect(c.written.stdout).toBe("");
      expect(c.written.stderr).toContain("x.json");
    });

    test("writes to a device instead of replacing it", async () => {
      const c = ctx({ out: windows ? "\\\\.\\NUL" : "/dev/null" });
      await emit(c.ctx, { a: 1 });
      expect(c.written.stdout).toBe("");
      expect(c.written.stderr).toStartWith("Wrote ");
    });

    test.skipIf(windows)("writes into a named pipe and leaves it a pipe", async () => {
      const out = join(dir, "pipe");
      execFileSync("mkfifo", [out]);
      const [text] = await Promise.all([readFile(out, "utf8"), emit(ctx({ out }).ctx, { a: 1 })]);
      expect(JSON.parse(text)).toEqual({ a: 1 });
      expect(statSync(out).isFIFO()).toBe(true);
    });

    test.skipIf(!canLink())("writes through a link, which stays a link", async () => {
      const target = join(dir, "target.json");
      const out = join(dir, "link.json");
      writeFileSync(target, "old");
      symlinkSync(target, out);
      await emit(ctx({ out }).ctx, { a: 1 });
      expect(lstatSync(out).isSymbolicLink()).toBe(true);
      expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ a: 1 });
      expect(readdirSync(dir).sort()).toEqual(["link.json", "target.json"]);
    });

    test.skipIf(!canLink())("creates the file a link points to when there is none", async () => {
      const out = join(dir, "link.json");
      symlinkSync(join(dir, "target.json"), out);
      await emit(ctx({ out }).ctx, { a: 1 });
      expect(lstatSync(out).isSymbolicLink()).toBe(true);
      expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ a: 1 });
    });

    test.skipIf(windows)("keeps the permissions of the file it replaces", async () => {
      const out = join(dir, "x.json");
      writeFileSync(out, "old");
      chmodSync(out, 0o640);
      await emit(ctx({ out }).ctx, { a: 1 });
      expect(statSync(out).mode & 0o777).toBe(0o640);
    });

    test("a failed write leaves no new file behind", async () => {
      const out = join(dir, "taken");
      mkdirSync(join(out, "child"), { recursive: true });
      const c = ctx({ out });
      await expect(emit(c.ctx, { a: 1 })).rejects.toMatchObject({ exit: 1 });
      expect(JSON.parse(c.written.stdout)).toEqual({ a: 1 });
      expect(readdirSync(dir)).toEqual(["taken"]);
      expect(readdirSync(out)).toEqual(["child"]);
    });

    test("a failure before writing keeps the existing file", async () => {
      const out = join(dir, "x.json");
      writeFileSync(out, "old");
      await expect(emit(ctx({ out }).ctx, { a: 1n })).rejects.toThrow();
      expect(readFileSync(out, "utf8")).toBe("old");
      expect(readdirSync(dir)).toEqual(["x.json"]);
    });
  });
});

test("a closed pipe stops the writing quietly; another failure is reported once", () => {
  const stream = new EventEmitter() as EventEmitter & { write(text: string): void };
  const written: string[] = [];
  const messages: string[] = [];
  stream.write = (text) => written.push(text);
  const out = guardOutput(stream, (m) => messages.push(m));
  out("a");
  stream.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  out("b");
  expect(written).toEqual(["a"]);
  expect(messages).toEqual([]);

  const error = Object.assign(new Error("disk full"), { code: "ENOSPC" });
  stream.removeAllListeners();
  const failing = guardOutput(stream, (m) => messages.push(m));
  stream.emit("error", error);
  failing("c");
  expect(written).toEqual(["a"]);
  stream.emit("error", error);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("disk full");
});

test("colour needs a terminal and respects NO_COLOR and TERM=dumb", () => {
  expect(colorFor({}, true)).toBe(true);
  expect(colorFor({}, false)).toBe(false);
  expect(colorFor({ NO_COLOR: "1" }, true)).toBe(false);
  expect(colorFor({ TERM: "dumb" }, true)).toBe(false);
});
