import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { Io } from "./commands.js";
import { processIo } from "./terminal.js";
import { cells, graphemes } from "./width.js";

const KEYS: Record<string, string> = {
  up: "\u001b[A", down: "\u001b[B", right: "\u001b[C", left: "\u001b[D", home: "\u001b[H", end: "\u001b[F",
  pageup: "\u001b[5~", pagedown: "\u001b[6~", delete: "\u001b[3~",
  enter: "\r", esc: "\u001b", backspace: "\u007f", "ctrl-c": "\u0003",
};

/** What a terminal window shows after some output: enough of one for what this tool writes. */
function emulator(size: { columns: number; rows: number }) {
  let lines: string[][] = [[]];
  let row = 0;
  let column = 0;
  const state = { cursorShown: true, pasteMode: false };
  const down = () => { row++; lines[row] ??= []; };
  const put = (text: string) => {
    for (const mark of graphemes(text)) {
      const wide = cells(mark);
      if (column + wide > size.columns) { down(); column = 0; }
      while (lines[row].length < column) lines[row].push(" ");
      lines[row].splice(column, wide, mark, ...Array(Math.max(0, wide - 1)).fill(""));
      column += wide;
    }
  };
  const control = (mode: string, n: string, letter: string) => {
    const count = Number(n) || 1;
    if (mode) {
      if (n === "25") state.cursorShown = letter === "h";
      if (n === "2004") state.pasteMode = letter === "h";
    } else if (letter === "A") row = Math.max(0, lines.length - size.rows, row - count); // Not above the window.
    else if (letter === "B") row = Math.min(lines.length - 1, row + count);
    else if (letter === "C") column = Math.min(size.columns - 1, column + count);
    else if (letter === "D") column = Math.max(0, column - count);
    else if (letter === "G") column = count - 1;
    else if (letter === "J" || letter === "K") {
      lines[row] = lines[row].slice(0, column);
      if (letter === "J") lines = lines.slice(0, row + 1);
    }
  };
  return {
    state,
    write(text: string) {
      for (const [, mode, n, letter, plain] of text.matchAll(/\u001b\[(\??)([\d;]*)([A-Za-z])|([^\u001b]+)/g)) {
        if (letter) control(mode, n, letter);
        else for (const part of plain.split(/(\r|\n)/)) {
          if (part === "\r") column = 0;
          else if (part === "\n") { down(); column = 0; }
          else put(part);
        }
      }
    },
    /** Lines too long for a narrower window are wrapped again, as most terminals do. */
    narrow(columns: number) {
      const wrapped = lines.map((line) => Array.from({ length: Math.max(1, Math.ceil(line.length / columns)) }, (_, i) => line.slice(i * columns, (i + 1) * columns)));
      row = wrapped.slice(0, row).flat().length + Math.floor(Math.max(0, column - 1) / columns);
      column = Math.min(column % columns, columns - 1);
      lines = wrapped.flat();
    },
    text: () => lines.map((line) => line.join("").trimEnd()).join("\n").trimEnd(),
    cursor: () => ({ row, column }),
  };
}

/**
 * A terminal for tests: `io` is the real one, over streams that take key presses and keep what is
 * shown. Its clock moves only with `press`, `elapse` and what sleeps.
 */
export function testTerminal(over: { env?: Io["env"]; columns?: number; rows?: number; home?: string } = {}) {
  const size = { columns: over.columns ?? 100, rows: over.rows ?? 40 };
  const screen = emulator(size);
  const written = { stdout: "", stderr: "" };
  const exits: unknown[] = [];
  let clock = 0;
  let timers: { due: number; fn: () => void }[] = [];

  const output = (name: "stdout" | "stderr") =>
    Object.assign(new EventEmitter(), {
      isTTY: true, ...size,
      write: (text: string) => { written[name] += text; screen.write(text); return true; },
    });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: (on: boolean) => { stdin.isRaw = on; return stdin; } });
  const proc = Object.assign(new EventEmitter(), {
    stdin, stdout: output("stdout"), stderr: output("stderr"),
    env: { WT_SESSION: "test", ...over.env }, exitCode: undefined,
    exit: (code: unknown) => { exits.push(code); },
  });
  const io = processIo(proc as unknown as Parameters<typeof processIo>[0], () => clock);
  io.home = over.home ?? "";
  io.after = (ms, fn) => {
    const timer = { due: clock + ms, fn };
    timers.push(timer);
    return () => { timers = timers.filter((t) => t !== timer); };
  };
  io.sleep = async (ms) => { await new Promise((resolve) => setImmediate(resolve)); clock += ms; };

  return {
    io, proc, stdin, screen, written, exits,
    /** Moves the clock without anything coming due, as slow work does. */
    spend(ms: number) { clock += ms; },
    shown: () => screen.text(),
    /** What arrives at once, as from a paste. */
    send(text: string) { clock += 1000; stdin.write(text); },
    /** Presses keys one at a time: the names above, or text to type. */
    async press(...keys: string[]) {
      for (const key of keys) {
        for (const part of KEYS[key] ? [KEYS[key]] : graphemes(key)) {
          clock += 1000;
          stdin.write(part);
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
    },
    /** Lets a time limit come due once whatever has arrived has been read. */
    async quiet(ms: number) {
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      this.elapse(ms);
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    },
    elapse(ms: number) {
      clock += ms;
      const due = timers.filter((t) => t.due <= clock);
      timers = timers.filter((t) => t.due > clock);
      for (const { fn } of due) fn();
    },
    resize(columns: number, rows = size.rows) {
      if (columns < size.columns) screen.narrow(columns);
      Object.assign(size, { columns, rows });
      Object.assign(proc.stdout, size).emit("resize");
    },
    /** Lets the tool work until the window shows some text. */
    async until(text: string | RegExp) {
      const found = () => (typeof text === "string" ? screen.text().includes(text) : text.test(screen.text()));
      // Esc alone is only told from an arrow key after a moment of real time.
      for (const end = performance.now() + 2_000; performance.now() < end; ) {
        if (found()) return;
        await new Promise((resolve) => setImmediate(resolve));
      }
      throw new Error(`The window never showed ${text}. It shows:\n${screen.text()}`);
    },
    /** Whether the terminal is as a program that ends must leave it. */
    restored: () => !stdin.isRaw && screen.state.cursorShown && !screen.state.pasteMode && stdin.listenerCount("keypress") === 0,
  };
}
