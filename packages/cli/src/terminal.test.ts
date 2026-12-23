import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { ask, processIo } from "./terminal.js";

function streams() {
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = "";
  output.on("data", (d) => { shown += d; });
  return { input, output, shown: () => shown };
}

test("a hidden answer is not echoed", async () => {
  const s = streams();
  const answer = ask(s.input, s.output, "Key: ", true);
  s.input.write("secret-value\r");
  expect(await answer).toBe("secret-value");
  expect(s.shown()).toBe("Key: \n");
});

test("a visible answer is echoed", async () => {
  const s = streams();
  const answer = ask(s.input, s.output, "Name: ");
  s.input.write("Bo\r");
  expect(await answer).toBe("Bo");
  // readline moves the cursor between the question and the answer.
  expect(s.shown()).toContain("Name: ");
  expect(s.shown()).toContain("Bo");
});

test("input ending without an answer means not run", async () => {
  const s = streams();
  const answer = ask(s.input, s.output, "Go? ");
  s.input.end();
  await expect(answer).rejects.toMatchObject({ exit: 4 });
});

describe("stdout failing after the command has finished", () => {
  /** A process whose stdout reports a failure as an event, as a full disk does. */
  function failing(code: string, sent: string | undefined, exitCode?: number) {
    const stdout = Object.assign(new EventEmitter(), { write: () => true });
    let shown = "";
    const stderr = { write: (text: string) => { shown += text; return true; } };
    const proc = Object.assign(new EventEmitter(), { stdin: {}, stdout, stderr, env: {}, exitCode });
    const io = processIo(proc as unknown as Parameters<typeof processIo>[0]);
    if (sent) io.wentThrough(sent);
    io.out("result");
    stdout.emit("error", Object.assign(new Error("no space left"), { code }));
    proc.emit("exit");
    return { exit: proc.exitCode, shown };
  }

  test("exits 1 when nothing was paid for", () => {
    const { exit, shown } = failing("ENOSPC", undefined);
    expect(exit).toBe(1);
    expect(shown).not.toContain("went through");
  });

  test("exits 6 and says so when something was", () => {
    const { exit, shown } = failing("ENOSPC", "The scan");
    expect(exit).toBe(6);
    expect(shown).toContain("no space left");
    expect(shown).toContain("The scan went through. Do not run it again.");
  });

  test("keeps a failure already set", () => {
    expect(failing("ENOSPC", "The scan", 7).exit).toBe(7);
  });

  test("a reader that closed early is not a failure", () => {
    expect(failing("EPIPE", "The scan")).toEqual({ exit: undefined, shown: "" });
  });
});

test("after calls back once the time has passed, unless it is cancelled", async () => {
  const io = processIo(Object.assign(new EventEmitter(), {
    stdin: {}, stdout: new PassThrough(), stderr: new PassThrough(), env: {},
  }) as unknown as Parameters<typeof processIo>[0]);
  const called: string[] = [];
  io.after(1, () => called.push("kept"));
  io.after(1, () => called.push("cancelled"))();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(called).toEqual(["kept"]);
});

test("the width is the window's at the time it is asked for", () => {
  const stdout = Object.assign(new PassThrough(), { columns: 80 });
  const io = processIo(Object.assign(new EventEmitter(), {
    stdin: {}, stdout, stderr: new PassThrough(), env: {},
  }) as unknown as Parameters<typeof processIo>[0]);
  expect(io.columns).toBe(80);
  stdout.columns = 30;
  expect(io.columns).toBe(30);
});
