import type { Io } from "./commands.js";
import type { Key } from "./keys.js";
import { personPresent } from "./person.js";
import { cells, cut } from "./width.js";

/** The person wants to leave, with the exit code to end with. */
export class Quit extends Error {
  constructor(readonly exit: number) {
    super("Quit");
  }
}

const INTERRUPTED = 130;

/** Whether single keys can be read and a list drawn over: a person at a terminal, and not a script, an agent or CI. */
export const isInteractive = (io: Io): boolean =>
  Boolean(io.keys) && personPresent(io) && io.env.TERM !== "dumb";

export type Style = {
  red(text: string): string;
  blue(text: string): string;
  bold(text: string): string;
  pointer: string;
  dot: string;
  move: string;
};

/** The colours and marks this terminal can show. */
export function styleOf(io: Io, platform: NodeJS.Platform = process.platform): Style {
  const { env } = io;
  const exact = /^(truecolor|24bit)$/i.test(env.COLORTERM ?? "") || Boolean(env.WT_SESSION);
  const paint = (code: string) => (text: string) => (io.color && text ? `\u001b[${code}m${text}\u001b[0m` : text);
  // The older Windows console and the Linux text console have no glyphs for these.
  const glyphs = env.TERM !== "linux" && (platform !== "win32" || Boolean(env.WT_SESSION || env.TERM_PROGRAM));
  return {
    // #E7292C and #4B88FF, or the nearest of the 256 colours.
    red: paint(exact ? "38;2;231;41;44" : "38;5;160"),
    blue: paint(exact ? "38;2;75;136;255" : "38;5;69"),
    bold: paint("1"),
    ...(glyphs ? { pointer: "❯", dot: "·", move: "↑↓" } : { pointer: ">", dot: "-", move: "up/down" }),
  };
}

export const windowSize = (io: Io) => ({ columns: io.columns || 80, rows: io.rows || 24 });

/** Lines to show, and where the cursor is when it can be seen. */
export type Frame = { lines: string[]; cursor?: { line: number; column: number } };

/** Draws frames in the same place, touching nothing above them. */
function painter(io: Io) {
  let drawn: { widths: number[]; line: number; column: number } | undefined;

  /** Goes to where the last frame started and clears from there. */
  const erase = () => {
    if (!drawn) return "";
    // In a window made narrower since, the lines have been wrapped and take more rows.
    const { columns } = windowSize(io);
    const above = drawn.widths.slice(0, drawn.line).reduce((rows, width) => rows + Math.max(1, Math.ceil(width / columns)), 0);
    const up = above + Math.floor(Math.max(0, drawn.column - 1) / columns);
    drawn = undefined;
    return `${up ? `\u001b[${up}A` : ""}\r\u001b[J`;
  };

  return {
    draw(frame: Frame) {
      const { columns, rows } = windowSize(io);
      // A frame taller than the window could not be drawn over, so only its end is shown.
      const dropped = Math.max(0, frame.lines.length - Math.max(1, rows - 1));
      const lines = frame.lines.slice(dropped).map((line) => cut(line, columns - 1));
      const widths = lines.map(cells);
      const end = lines.length - 1;
      const line = Math.max(0, frame.cursor ? frame.cursor.line - dropped : end);
      const column = frame.cursor ? Math.min(frame.cursor.column, columns - 1) : widths[end];
      const toCursor = frame.cursor ? `${end > line ? `\u001b[${end - line}A` : ""}\r${column ? `\u001b[${column}C` : ""}` : "";
      io.err(`${erase()}${lines.join("\r\n")}${toCursor}`);
      drawn = { widths, line, column };
    },
    clear() {
      const text = erase();
      if (text) io.err(text);
    },
  };
}

export type View = { frame(): Frame; key(key: Key): void };
export type Controls<T> = { done(value: T): void; fail(error: unknown): void; redraw(): void };

/** Shows something that changes with each key until it is done, and then removes it. Ctrl-C and the end of the input quit. */
export function interact<T>(io: Io, showCursor: boolean, start: (controls: Controls<T>) => View): Promise<T> {
  return new Promise((resolve, reject) => {
    const paint = painter(io);
    let over = false;
    let close = () => {};
    const finish = (settle: () => void) => {
      if (over) return;
      over = true;
      try {
        paint.clear();
      } finally {
        close();
        settle();
      }
    };
    const fail = (error: unknown) => finish(() => reject(error));
    // The key reader swallows what is thrown in it, so a failure ends the prompt instead.
    const attempt = (work: () => void) => {
      if (over) return;
      try {
        work();
      } catch (error) {
        fail(error);
      }
    };
    const redraw = () => attempt(() => paint.draw(view.frame()));
    const view = start({ done: (value) => finish(() => resolve(value)), fail, redraw });
    close = io.keys!.listen(
      {
        key(key) {
          if (key.ctrl && key.name === "c") return fail(new Quit(INTERRUPTED));
          attempt(() => view.key(key));
          redraw();
        },
        end: () => fail(new Quit(0)),
        resize: redraw,
      },
      showCursor,
    );
    redraw();
  });
}
