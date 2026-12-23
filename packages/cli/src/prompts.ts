import type { Io } from "./commands.js";
import type { Key } from "./keys.js";
import { safeText } from "./output.js";
import { interact, Quit, styleOf, windowSize } from "./screen.js";
import { cells, cut, graphemes } from "./width.js";

const INDENT = "   ";

/** Text from anywhere, made safe to show on one line. */
export const oneLine = (text: string) => safeText(text).replace(/\s+/g, " ").trim();

const isEnter = (key: Key) => key.name === "return" || key.name === "enter";

export type Item<T> = {
  label: string;
  hint?: string;
  value: T;
  /** Always in sight at the end of the list, whatever is typed to filter it. */
  pinned?: boolean;
};

export type SelectOptions<T> = {
  /** Lines above the title. */
  context?: string[];
  /** Something to know about the list, under its title. */
  notice?: string;
  /** The item to start on. */
  initial?: (value: T) => boolean;
  /** Typing narrows the list down, so q is a letter and does not quit. */
  filter?: boolean;
  /** The first letter of an item picks it. */
  letters?: boolean;
  /** Loads the rest of the list, once it is needed. */
  more?: () => Promise<Item<T>[]>;
};

/** Lets the person pick from a list. Undefined is going back. */
export async function select<T>(io: Io, title: string, given: Item<T>[], options: SelectOptions<T> = {}): Promise<T | undefined> {
  const style = styleOf(io);
  const clean = (item: Item<T>): Item<T> => ({ ...item, label: oneLine(item.label), hint: item.hint && oneLine(item.hint).replaceAll(" · ", ` ${style.dot} `) });
  const all = given.map(clean);
  const items = all.filter((item) => !item.pinned);
  const pinned = all.filter((item) => item.pinned);
  let filter = "";
  let current = all.find((item) => options.initial?.(item.value)) ?? items[0] ?? pinned[0];
  let top = 0;
  let height = 1;
  let more = options.more;
  let status = "";

  const matching = () => {
    const words = filter.toLowerCase().split(" ").filter(Boolean);
    return words.length ? items.filter((item) => words.every((word) => `${item.label} ${item.hint ?? ""}`.toLowerCase().includes(word))) : items;
  };

  return interact<T | undefined>(io, false, ({ done, redraw }) => {
    const loadMore = () => {
      if (!more) return;
      const load = more;
      more = undefined;
      status = "Loading the rest…";
      load().then(
        (rest) => {
          const nothingFound = !matching().length;
          items.push(...rest.map(clean));
          status = "";
          if (nothingFound) current = matching()[0] ?? current;
        },
        () => { status = "The rest could not be loaded."; },
      ).finally(redraw);
    };

    const row = (item: Item<T>, labelWidth: number) => {
      const label = item.hint ? cut(item.label, labelWidth) : item.label;
      const gap = item.hint ? `${" ".repeat(Math.max(0, labelWidth - cells(label)))}  ${style.blue(item.hint)}` : "";
      return item === current ? `${INDENT}${style.red(`${style.pointer} ${label}`)}${gap}` : `${INDENT}  ${label}${gap}`;
    };

    return {
      frame() {
        const { columns, rows } = windowSize(io);
        const shown = matching();
        const { context = [], notice } = options;
        const above = [
          `${INDENT}${style.bold(title)}`,
          ...(notice ? [`${INDENT}${style.blue(notice)}`] : []),
          ...(filter ? [`${INDENT}Filter: ${filter}`] : []),
          ...(filter && !shown.length && !status ? [`${INDENT}  Nothing matches.`] : []),
        ];
        const keys = [`${style.move} move`, options.filter && "type to filter", "enter select", "esc back", !options.filter && "q quit"];
        const below = ["", `${INDENT}${style.blue(keys.filter(Boolean).join("   "))}`];

        const room = rows - 1 - above.length - below.length - pinned.length - (status ? 1 : 0);
        // In a low window the lines above the title give way to the list.
        const kept = Math.max(0, Math.min(context.length, room - Math.min(shown.length, 8)));
        height = Math.max(1, Math.min(shown.length, room - kept));
        const scrolls = shown.length > height;
        if (scrolls) height = Math.max(1, height - (status ? 0 : 1));
        const at = shown.indexOf(current);
        if (at >= 0) top = Math.min(at, Math.max(top, at - height + 1));
        top = Math.max(0, Math.min(top, shown.length - height));

        const position = scrolls ? `${top + 1}-${Math.min(top + height, shown.length)} of ${shown.length}` : "";
        const note = [position, status].filter(Boolean).join("   ");
        const widest = Math.max(0, ...[...shown, ...pinned].map((item) => cells(item.label)));
        const widestHint = Math.max(0, ...shown.map((item) => cells(item.hint ?? "")));
        // Labels are cut only when they and the hints do not both fit, and then to half the window.
        const labelWidth = Math.min(widest + 4, Math.max(12, Math.floor(columns / 2), columns - 8 - widestHint));
        return {
          lines: [
            ...context.slice(context.length - kept),
            ...above,
            ...shown.slice(top, top + height).map((item) => row(item, labelWidth)),
            ...(note ? [`${INDENT}  ${style.blue(note)}`] : []),
            ...pinned.map((item) => row(item, labelWidth)),
            ...below,
          ],
        };
      },

      key(key) {
        const list = [...matching(), ...pinned];
        const at = Math.max(0, list.indexOf(current));
        const go = (to: number) => { current = list[Math.max(0, Math.min(to, list.length - 1))] ?? current; };
        const page = Math.max(1, height - 1);
        if (isEnter(key)) return !key.pasted && list.length ? done(current.value) : undefined;
        if (key.name === "escape") return done(undefined);
        if (key.name === "up") go(at ? at - 1 : list.length - 1);
        else if (key.name === "down") go(at < list.length - 1 ? at + 1 : 0);
        else if (key.name === "home") go(0);
        else if (key.name === "end") go(matching().length - 1);
        else if (key.name === "pageup") go(at - page);
        else if (key.name === "pagedown") go(at + page);
        else if (options.filter && (key.text || key.name === "backspace")) {
          filter = key.text ? (filter + key.text).trimStart() : graphemes(filter).slice(0, -1).join("");
          current = matching()[0] ?? pinned[0] ?? current;
          top = 0;
        } else if (key.text && !key.pasted) {
          if (key.text === "q") throw new Quit(0);
          const answer = options.letters && list.find((item) => item.label[0].toLowerCase() === key.text?.toLowerCase());
          if (answer) return done(answer.value);
        }
        if (more && (filter || matching().indexOf(current) >= items.length - height)) loadMore();
      },
    };
  });
}

/** A yes or no question, on no unless told otherwise. Undefined is going back. */
export const confirm = (io: Io, label: string, options: { context?: string[]; notice?: string; initial?: boolean } = {}): Promise<boolean | undefined> =>
  select(io, label, [{ label: "Yes", value: true }, { label: "No", value: false }], {
    ...options,
    letters: true,
    initial: (value) => value === (options.initial ?? false),
  });

export type TextOptions = {
  context?: string[];
  help?: string;
  initial?: string;
  /** What is wrong with an answer, if anything. */
  check?: (value: string) => string | undefined;
};

/** Asks for one line of text. Undefined is going back. */
export async function text(io: Io, label: string, { context = [], help, initial = "", check }: TextOptions = {}): Promise<string | undefined> {
  const style = styleOf(io);
  let before = initial;
  let after = "";
  let problem = "";

  return interact<string | undefined>(io, true, ({ done }) => ({
    frame() {
      const { columns } = windowSize(io);
      const start = `${INDENT}${style.red(style.pointer)} `;
      // What does not fit is left out on the left, so that the cursor stays in sight.
      const room = Math.max(1, columns - 2 - cells(start));
      const left = graphemes(before);
      while (cells(left.join("")) > room) left.shift();
      const seen = left.join("");
      const lines = [...context, `${INDENT}${style.bold(oneLine(label))}`, ...(help ? [`${INDENT}${style.blue(oneLine(help))}`] : [])];
      const cursor = { line: lines.length, column: cells(start + seen) };
      lines.push(start + seen + after, ...(problem ? [`${INDENT}  ${problem}`] : []), "", `${INDENT}${style.blue("enter accept   esc back")}`);
      return { lines, cursor };
    },

    key(key) {
      if (isEnter(key) && !key.pasted) {
        const value = (before + after).trim();
        problem = check?.(value) ?? "";
        return problem ? undefined : done(value);
      }
      if (key.name === "escape") return done(undefined);
      // A line break or a tab in a paste becomes a space, so the text stays one line.
      const typed = isEnter(key) || key.name === "tab" ? (key.pasted && before && !before.endsWith(" ") ? " " : "") : safeText(key.text ?? "");
      if (typed) before += typed;
      else if (key.name === "backspace") before = graphemes(before).slice(0, -1).join("");
      else if (key.name === "delete") after = graphemes(after).slice(1).join("");
      else if (key.name === "left") {
        const moved = graphemes(before).at(-1) ?? "";
        before = before.slice(0, before.length - moved.length);
        after = moved + after;
      } else if (key.name === "right") {
        const moved = graphemes(after)[0] ?? "";
        before += moved;
        after = after.slice(moved.length);
      } else if (key.name === "home") [before, after] = ["", before + after];
      else if (key.name === "end") [before, after] = [before + after, ""];
      else if (key.ctrl && key.name === "u") before = "";
      else return;
      problem = "";
    },
  }));
}

/** Shows that something is being loaded until it is there. */
export function loading<T>(io: Io, what: string, work: () => Promise<T>, context: string[] = []): Promise<T> {
  return interact<T>(io, true, ({ done, fail }) => {
    work().then(done, fail);
    return { frame: () => ({ lines: [...context, `${INDENT}${what}…`] }), key: () => {} };
  });
}

/** Leaves what is on the screen there until the person has read it. */
export function pause(io: Io): Promise<void> {
  const style = styleOf(io);
  return interact<void>(io, true, ({ done }) => ({
    frame: () => ({ lines: [`${INDENT}${style.blue("press enter to go on")}`] }),
    key(key) {
      if (key.pasted) return;
      if (isEnter(key) || key.name === "escape") done();
      else if (key.text === "q") throw new Quit(0);
    },
  }));
}
