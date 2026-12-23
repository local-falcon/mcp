import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandLine, neededCommand, suggestion } from "./shell.js";

/** Reads a command line the way a shell does, for the quoting this tool uses. Anything a shell would act on is an error. */
function read(line: string, platform: "win32" | "linux"): string[] {
  const powershell = platform === "win32";
  const quote = powershell ? /['\u2018-\u201b]/ : /'/;
  const active = powershell ? /[\s"`$,;(){}|&<>@#%*?~=]/ : /[\s"`$;(){}|&<>#*?~![\]=]/;
  const words: string[] = [];
  let word: string | undefined;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (quote.test(line[i])) {
      word ??= "";
      for (i++; ; i++) {
        if (i >= line.length) throw new Error("unclosed quote");
        if (!quote.test(line[i])) word += line[i];
        else if (powershell && quote.test(line[i + 1] ?? "")) word += line[++i];
        else break;
      }
    } else if (!powershell && line[i] === "\\") word = (word ?? "") + line[++i];
    else if (active.test(line[i])) throw new Error(`the shell would act on ${line[i]} in ${line}`);
    else word = (word ?? "") + line[i];
  }
  return word === undefined ? words : [...words, word];
}

const VALUES = [
  "pizza", "pizza near me", 'the "best" pizza', "joe's pizza", "joe’s ‘pizza’", "$HOME $(whoami)", "`whoami`", "a,b, c",
  "café", "日本料理", "-pizza", "--yes", "a\\b\\", "a b\\", "50% off!", "%PATH%", "a;b", "a|b", "a&b", "a<b", "a>b", "a^b", "a b&c", "(a)", "a!b", "~", "#1 pizza",
  "@home", "*", "", "=x", "007", "1.50", "10kb", "1e5",
];
/** What cannot be passed on whole on Windows, so that no command with it is given. */
const NOT_ON_WINDOWS = ['the "best" pizza', "a b\\", "50% off!", "%PATH%", "a|b", "a&b", "a<b", "a>b", "a^b", "a b&c", ""];

describe.each(["win32", "linux"] as const)("a command line on %s", (platform) => {
  test.each(VALUES.filter((value) => platform !== "win32" || !NOT_ON_WINDOWS.includes(value)))("gives back %p", (value) => {
    const argv = ["scan", "run", "--place-id", "ChIJexample_123-abc", "--keyword", value, "--grid", "9"];
    expect(read(commandLine(argv, platform)!, platform)).toEqual(["localfalcon", ...argv]);
  });

  test("leaves plain words as they are", () => {
    const argv = ["scan", "run", "--place-id", "ChIJexample_123-abc", "--grid", "9", "--radius", "2.5", "--wait"];
    expect(commandLine(argv, platform)).toBe(`localfalcon ${argv.join(" ")}`);
  });
});

test.each(NOT_ON_WINDOWS)("on Windows there is no command with %p", (value) => {
  expect(commandLine(["scan", "run", "--keyword", value], "win32")).toBeUndefined();
});

test("a suggestion quotes its values, or leaves them out where they cannot be written", () => {
  expect(suggestion("reports wait", "1a2b", "3c4d")).toBe("localfalcon reports wait 1a2b 3c4d");
  expect(suggestion("reports list", "--place-id", "a;b")).toBe("localfalcon reports list --place-id 'a;b'");
  const quoted = suggestion("reports list", "--place-id", "a&b");
  expect(quoted).toBe(process.platform === "win32" ? "localfalcon reports list" : "localfalcon reports list --place-id 'a&b'");
});

test("a command that is nothing without its value is named in words when that cannot be written", () => {
  expect(neededCommand("locations add", "this place ID", ["a;b"])).toBe("localfalcon locations add 'a;b'");
  expect(neededCommand("reports wait", "the report keys", ["a&b", "1a2b"], "win32")).toBe('the "reports wait" command with the report keys');
});

/** Command lines run by a real shell, with a tool that prints the words it was given. */
describe("in a real shell", () => {
  const windows = process.platform === "win32";
  const values = VALUES.filter((value) => !windows || !NOT_ON_WINDOWS.includes(value));
  const lines = values.map((value) => commandLine(["scan", "--keyword", value, "end"])!);
  const expected = values.map((value) => JSON.stringify(["scan", "--keyword", value, "end"]));

  /** Runs a script in a folder that has the tool, as npm would install it, first on the path. */
  function arrived(launchers: Record<string, string>, script: string, text: string, shell: string, args: string[]): string[] {
    const dir = mkdtempSync(join(tmpdir(), "localfalcon-shell-"));
    try {
      mkdirSync(join(dir, "bin"));
      writeFileSync(join(dir, "words.cjs"), "console.log(JSON.stringify(process.argv.slice(2)));");
      for (const [name, content] of Object.entries(launchers)) {
        writeFileSync(join(dir, "bin", name), content);
        chmodSync(join(dir, "bin", name), 0o755);
      }
      writeFileSync(join(dir, script), text);
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PATH"));
      const path = `${join(dir, "bin")}${windows ? ";" : ":"}${process.env.PATH}`;
      const r = spawnSync(shell, [...args, join(dir, script)], { encoding: "utf8", env: { ...env, PATH: path }, timeout: 40_000 });
      expect(r.stderr).toBe("");
      return r.stdout.trim().split(/\r?\n/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const BATCH = '@ECHO off\r\nSETLOCAL\r\nSET dp0=%~dp0\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "node" "%dp0%..\\words.cjs" %*\r\n';
  const POWERSHELL = '$basedir = Split-Path $MyInvocation.MyCommand.Definition -Parent\n& "node.exe" "$basedir/../words.cjs" $args\nexit $LASTEXITCODE\n';

  test.skipIf(!windows).each([
    ["both launchers", { "localfalcon.cmd": BATCH, "localfalcon.ps1": POWERSHELL }],
    ["only the batch file", { "localfalcon.cmd": BATCH }],
  ])("Windows PowerShell gives back every value, with %s", (_name, launchers) => {
    const text = `\ufeff[Console]::OutputEncoding = [Text.Encoding]::UTF8\n${lines.join("\n")}\n`;
    expect(arrived(launchers as Record<string, string>, "run.ps1", text, "powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])).toEqual(expected);
  }, 45_000);

  test.skipIf(windows)("sh gives back every value", () => {
    const launcher = '#!/bin/sh\nexec node "$(dirname "$0")/../words.cjs" "$@"\n';
    expect(arrived({ localfalcon: launcher }, "run.sh", `${lines.join("\n")}\n`, "sh", [])).toEqual(expected);
  }, 45_000);
});

test("PowerShell would turn these into numbers, so they are quoted", () => {
  expect(commandLine(["007", "1.50", "10kb", "1e5", "0x10"], "win32")).toBe("localfalcon '007' '1.50' '10kb' '1e5' '0x10'");
});

test("PowerShell drops a bare --, and reads a word that starts with a dash as an option", () => {
  expect(commandLine(["--", "-x y"], "win32")).toBe("localfalcon '--' '-x y'");
});

test("text that could restyle or reorder the terminal is not printed", () => {
  expect(commandLine(["a\u001b[2J\u202eb"], "linux")).toBe("localfalcon 'a[2Jb'");
});
