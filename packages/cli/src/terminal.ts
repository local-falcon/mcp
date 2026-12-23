import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import type { Io } from "./commands.js";
import { CliError, EXIT, wentThrough } from "./errors.js";
import { keyReader } from "./keys.js";
import { colorFor, guardOutput } from "./output.js";

/** Asks one question. A hidden answer, such as a key, is never written back. */
export function ask(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, question: string, hidden = false): Promise<string> {
  if (hidden) output.write(question);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const lines = createInterface({ input, output: hidden ? silent : output, terminal: true, historySize: 0 });
  return new Promise((resolve, reject) => {
    lines.on("SIGINT", () => lines.close());
    lines.on("close", () => {
      if (hidden) output.write("\n");
      reject(new CliError("Cancelled.", EXIT.notRun));
    });
    lines.question(hidden ? "" : question, (answer) => {
      resolve(answer);
      lines.close();
    });
  });
}

const QUIET_MS = 50;

/**
 * Drops what has been typed so far, until nothing has come for a moment. The terminal is left in raw
 * mode and still being read, so that a question asked right after this gets only what is typed from then on.
 */
function dropTyped(stdin: NodeJS.ReadStream, after: Io["after"]): Promise<void> {
  return new Promise((resolve, reject) => {
    let cancel = () => {};
    const finish = (settle: () => void) => {
      cancel();
      stdin.off("data", onData);
      for (const event of ["end", "close", "error"]) stdin.off(event, onEnd);
      settle();
    };
    const onEnd = () => finish(() => {
      stdin.pause();
      try {
        stdin.setRawMode(false);
      } catch {
        // The terminal is gone, so there is nothing to put back.
      }
      reject(new CliError("Cancelled.", EXIT.notRun));
    });
    const wait = () => {
      cancel();
      cancel = after(QUIET_MS, () => finish(resolve));
    };
    // In raw mode Ctrl-C arrives as a character.
    const onData = (data: Buffer | string) => (data.toString().includes("\u0003") ? onEnd() : wait());

    if (stdin.readableEnded || stdin.destroyed) return onEnd();
    stdin.setRawMode(true);
    for (const event of ["end", "close", "error"]) stdin.on(event, onEnd);
    stdin.on("data", onData);
    stdin.resume();
    wait();
  });
}

/** The real process: questions and progress go to stderr, so stdout carries only data. */
export function processIo(
  proc: Pick<NodeJS.Process, "stdin" | "stdout" | "stderr" | "env" | "on" | "off" | "exit" | "exitCode"> = process,
  now: () => number = Date.now,
): Io {
  let outputFailed = false;
  let paid: string | undefined;
  // The failure can be reported after the command has finished, so the exit code is settled last.
  proc.on("exit", () => {
    if (outputFailed && !proc.exitCode) proc.exitCode = paid ? EXIT.partlyDone : EXIT.apiFailure;
  });
  const out = guardOutput(proc.stdout, (message) => {
    outputFailed = true;
    proc.stderr.write(paid ? `${message}${wentThrough(paid)}\n` : message);
  });
  const io: Io = {
    out,
    err: (s) => void proc.stderr.write(s),
    ask: async (question, hidden, fresh) => {
      if (fresh && proc.stdin.isTTY) await dropTyped(proc.stdin, io.after);
      return ask(proc.stdin, proc.stderr, question, hidden);
    },
    readStdin: async () => {
      proc.stdin.setEncoding("utf8");
      let text = "";
      for await (const chunk of proc.stdin) text += chunk;
      return text;
    },
    stdinTty: Boolean(proc.stdin.isTTY),
    stdoutTty: Boolean(proc.stdout.isTTY),
    stderrTty: Boolean(proc.stderr.isTTY),
    color: colorFor(proc.env, Boolean(proc.stdout.isTTY)),
    // Read when asked for: the window can be resized while a command waits.
    get columns() {
      return proc.stdout.columns;
    },
    get rows() {
      return proc.stdout.rows;
    },
    ...(proc.stdin.isTTY && { keys: keyReader(proc, now) }),
    env: proc.env,
    home: homedir(),
    now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    after: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
    wentThrough: (what) => { paid = what; },
  };
  return io;
}
