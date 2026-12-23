import { emitKeypressEvents, type Interface } from "node:readline";

export type Key = {
  /** The key, such as "up" or "return". */
  name?: string;
  ctrl?: boolean;
  /** What it types. */
  text?: string;
  /** It came with other keys rather than being pressed, so a line break in it must not choose anything. */
  pasted?: boolean;
};

export type KeyListener = {
  key(key: Key): void;
  /** The input is over, as when the window is closed. */
  end(): void;
  resize(): void;
};

/** Single key presses from a terminal. */
export type Keys = {
  /** Gives each key to `listener` until the function it returns is called. The cursor is hidden meanwhile unless `showCursor`. */
  listen(listener: KeyListener, showCursor: boolean): () => void;
  /** Puts the terminal back to normal, which must come before anything else reads from it. */
  release(): Promise<void>;
};

export type KeyProcess = Pick<NodeJS.Process, "stdin" | "stdout" | "stderr" | "on" | "off" | "exit">;

const HIDE_CURSOR = "\u001b[?25l";
const SHOW_CURSOR = "\u001b[?25h";
// With this on, most terminals mark where a paste starts and ends.
const PASTE_MARKS_ON = "\u001b[?2004h";
const PASTE_MARKS_OFF = "\u001b[?2004l";
const SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

// Esc alone looks like the start of an arrow key, so it is only taken as Esc after a moment.
const ESCAPE_MS = 50;
// Nobody presses the next key this soon, so what comes sooner is the rest of a paste.
const PASTE_GAP_MS = 15;
const PASTE_LONGEST_MS = 1_000;

/** Whether some input is more than one key. Arrows and the like are several characters but type nothing. */
const isSeveral = (chunk: string) => [...chunk.replace(/\u001b(\[|O)[\d;]*[A-Za-z~]/g, "")].length > 1 && !/^\u001b.$/u.test(chunk);

/**
 * Reads single keys. The terminal stays in raw mode from one listener to the next, because on Windows
 * leaving and entering it again loses keys, and goes back to normal at `release` or when the process ends.
 */
export function keyReader(proc: KeyProcess, now: () => number): Keys {
  const { stdin, stdout, stderr } = proc;
  let listener: KeyListener | undefined;
  let open = false;
  let several = false;
  let marked = false;
  let last = -Infinity;

  const onData = (data: Buffer | string) => {
    const chunk = data.toString();
    const time = now();
    // A paste whose end mark was lost must not switch the enter key off for good.
    if (marked && time - last > PASTE_LONGEST_MS) marked = false;
    several = isSeveral(chunk) || (time - last < PASTE_GAP_MS && !chunk.startsWith("\u001b"));
  };
  // Drawing takes time in which the rest of a paste arrives, so the gap is counted from when a chunk's keys have been dealt with.
  const onHandled = () => { last = now(); };
  const onKey = (typed: string | undefined, key: { name?: string; ctrl?: boolean; meta?: boolean } = {}) => {
    if (key.name === "paste-start" || key.name === "paste-end") {
      marked = key.name === "paste-start";
      return;
    }
    const text = typed && !key.ctrl && !key.meta && !/\p{Cc}/u.test(typed) ? typed : undefined;
    listener?.key({ name: key.name, ctrl: key.ctrl, text, pasted: marked || several });
  };
  const onEnd = () => listener?.end();
  const onResize = () => listener?.resize();

  const restore = () => {
    if (!open) return;
    open = false;
    stdin.off("data", onData);
    stdin.off("keypress", onKey);
    stdin.off("data", onHandled);
    for (const event of ["end", "close", "error"]) stdin.off(event, onEnd);
    stdout.off("resize", onResize);
    proc.off("exit", restore);
    for (const signal of Object.keys(SIGNALS)) proc.off(signal, onSignal);
    stderr.write(PASTE_MARKS_OFF + SHOW_CURSOR);
    try {
      stdin.setRawMode(false);
    } catch {
      // The terminal is gone, so there is nothing to put back.
    }
  };
  const onSignal = (signal: keyof typeof SIGNALS) => {
    restore();
    stderr.write("\n");
    proc.exit(SIGNALS[signal]);
  };

  const start = () => {
    open = true;
    proc.on("exit", restore);
    for (const signal of Object.keys(SIGNALS)) proc.on(signal, onSignal);
    stdin.setRawMode(true);
    // First in line, so that it is known what a key came with before the key itself.
    stdin.prependListener("data", onData);
    // Only the time is read from the second argument.
    emitKeypressEvents(stdin, { escapeCodeTimeout: ESCAPE_MS } as unknown as Interface);
    stdin.on("keypress", onKey);
    // After the reader of key presses, which started listening with the line above.
    stdin.on("data", onHandled);
    for (const event of ["end", "close", "error"]) stdin.on(event, onEnd);
    stdout.on("resize", onResize);
    stderr.write(PASTE_MARKS_ON);
    stdin.resume();
  };

  return {
    listen(own, showCursor) {
      listener = own;
      if (stdin.readableEnded || stdin.destroyed) queueMicrotask(() => { if (listener === own) own.end(); });
      else if (!open) start();
      if (!showCursor) stderr.write(HIDE_CURSOR);
      return () => {
        if (listener !== own) return;
        listener = undefined;
        if (!showCursor) stderr.write(SHOW_CURSOR);
      };
    },
    async release() {
      if (!open) return;
      stdin.pause();
      // The stream stops reading a moment later. Until then, leaving raw mode would start a read of a whole line.
      await new Promise((resolve) => setImmediate(resolve));
      restore();
    },
  };
}
