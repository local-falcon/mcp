import { afterEach, describe, expect, test } from "bun:test";
import { confirm, loading, pause, select, text, type Item } from "./prompts.js";
import { testTerminal } from "./testTerminal.js";

const items = (n: number): Item<number>[] => Array.from({ length: n }, (_, i) => ({ label: `Item ${i + 1}`, hint: `hint ${i + 1}`, value: i + 1 }));
let t: ReturnType<typeof testTerminal>;
const open = (over?: Parameters<typeof testTerminal>[0]) => (t = testTerminal(over));
/** The label of the row that is marked. */
const marked = () => /[❯>] (.*?)(?:  |$)/m.exec(t.shown())?.[1];

// However a prompt ends, the terminal is left as it was found.
afterEach(async () => {
  expect(t.screen.state.cursorShown).toBe(true);
  await t.io.keys!.release();
  expect(t.restored()).toBe(true);
  expect(t.proc.listenerCount("SIGTERM")).toBe(0);
  expect(t.proc.stdout.listenerCount("resize")).toBe(0);
});

test("the terminal is taken once for a run of prompts, and can be taken again", async () => {
  open();
  const modes: boolean[] = [];
  const { setRawMode } = t.stdin;
  t.stdin.setRawMode = (on) => {
    modes.push(on);
    // Leaving raw mode while the input is being read would lose keys on Windows.
    if (!on) expect(t.stdin.isPaused()).toBe(true);
    return setRawMode(on);
  };
  for (let i = 0; i < 3; i++) {
    const answer = text(t.io, "Name");
    await t.press("Bo", "enter");
    expect(await answer).toBe("Bo");
  }
  expect(modes).toEqual([true]);
  await t.io.keys!.release();
  expect(t.restored()).toBe(true);
  const answer = text(t.io, "Name");
  await t.press("Al", "enter");
  expect(await answer).toBe("Al");
  expect(modes).toEqual([true, false, true]);
});

describe("select", () => {
  test("shows the list, moves, and gives the value", async () => {
    open();
    const answer = select(t.io, "Pick", items(3));
    expect(t.shown()).toBe(
      ["   Pick", "   ❯ Item 1      hint 1", "     Item 2      hint 2", "     Item 3      hint 3", "", "   ↑↓ move   enter select   esc back   q quit"].join("\n"),
    );
    expect(t.stdin.isRaw).toBe(true);
    expect(t.screen.state.cursorShown).toBe(false);
    await t.press("down", "down", "down", "up", "enter");
    expect(await answer).toBe(3);
    expect(t.shown()).toBe("");
  });

  test.each([
    [["end"], "Item 50"],
    [["end", "home"], "Item 1"],
    [["up"], "Item 50"],
    [["pagedown"], "Item 6"],
    [["pagedown", "pagedown", "pageup"], "Item 6"],
  ])("%p scrolls a list taller than the window to %p", async (keys, label) => {
    open({ rows: 11 });
    const answer = select(t.io, "Pick", items(50));
    await t.press(...keys);
    expect(marked()).toBe(label);
    expect(t.shown().split("\n").length).toBeLessThan(11);
    expect(t.shown()).toContain("of 50");
    await t.press("esc");
    expect(await answer).toBeUndefined();
  });

  test("a frame never takes more than the window, whatever is above the list", async () => {
    open({ rows: 9 });
    t.io.err("Earlier output\n");
    const answer = select(t.io, "Pick", items(30), { context: Array.from({ length: 20 }, (_, i) => `line ${i}`) });
    await t.press("down", "down");
    expect(marked()).toBe("Item 3");
    expect(t.shown().match(/Pick/g)).toHaveLength(1);
    await t.press("enter");
    expect(await answer).toBe(3);
    expect(t.shown()).toBe("Earlier output");
  });

  test("typing filters, and q is then a letter", async () => {
    open({ rows: 12 });
    const list = ["Quick Pizza", "Cafe", "Pizza Quay", ...items(30).map((i) => i.label)].map((label) => ({ label, value: label }));
    const answer = select(t.io, "Pick", [...list, { label: "Type one", value: "type", pinned: true }], { filter: true });
    await t.press("pizza q");
    expect(t.shown()).toContain("Quick Pizza");
    expect(t.shown()).toContain("Pizza Quay");
    expect(t.shown()).not.toContain("Cafe");
    expect(t.shown()).toContain("Type one");
    await t.press("backspace", "down", "enter");
    expect(await answer).toBe("Pizza Quay");
  });

  test("a filter that matches nothing leaves the choice that is always there", async () => {
    open();
    const answer = select(t.io, "Pick", [{ label: "Cafe", value: 1 }, { label: "Type one", value: 2, pinned: true }], { filter: true });
    await t.press("zzz");
    expect(t.shown()).toContain("Nothing matches");
    expect(marked()).toBe("Type one");
    await t.press("enter");
    expect(await answer).toBe(2);
  });

  test("the rest of a long list is loaded once it is needed", async () => {
    open({ rows: 12 });
    let loads = 0;
    const more = async () => { loads++; return [{ label: "Far Cafe", value: 99 }]; };
    const answer = select(t.io, "Pick", items(30), { filter: true, more });
    await t.press("down");
    expect(loads).toBe(0);
    await t.press("far");
    await t.until("Far Cafe");
    expect(marked()).toBe("Far Cafe");
    await t.press("enter");
    expect(await answer).toBe(99);
    expect(loads).toBe(1);
  });

  test("not being able to load the rest is said, and the list still works", async () => {
    open({ rows: 12 });
    const answer = select(t.io, "Pick", items(30), { filter: true, more: async () => { throw new Error("no\u001b[2J"); } });
    await t.press("end");
    await t.until("The rest could not be loaded.");
    await t.press("enter");
    expect(await answer).toBe(30);
  });

  test("names cannot control the terminal", async () => {
    open();
    const answer = select(t.io, "Pick", [{ label: "Bad\u001b[2J\u202e\nName", hint: "x\u0007y", value: 1 }]);
    expect(t.shown()).toContain("❯ Bad[2J Name");
    expect(t.written.stderr).not.toContain("\u001b[2J");
    expect(t.written.stderr).not.toMatch(/[\u0007\u202e]/);
    await t.press("enter");
    await answer;
  });

  test("a line is cut to the window by its width, and the frame is redrawn when the window changes", async () => {
    open({ columns: 60 });
    t.io.err("Earlier output\n");
    const answer = select(t.io, "Pick", [{ label: "日本料理店".repeat(3), hint: "address ".repeat(10), value: 1 }, ...items(3)]);
    for (const columns of [40, 23, 90]) {
      t.resize(columns);
      expect(t.shown().split("\n")).toHaveLength(8);
      expect(t.shown().startsWith("Earlier output\n   Pick\n")).toBe(true);
    }
    await t.press("enter");
    expect(await answer).toBe(1);
    expect(t.shown()).toBe("Earlier output");
  });

  test("without colour the row is still marked, and nothing is styled", async () => {
    open({ env: { NO_COLOR: "1" } });
    const answer = select(t.io, "Pick", items(2));
    expect(marked()).toBe("Item 1");
    expect(t.written.stderr).not.toMatch(/\u001b\[[\d;]*m/);
    await t.press("enter");
    await answer;
  });

  test("a terminal without the glyphs gets plain ones", async () => {
    open({ env: { TERM: "linux" } });
    const answer = select(t.io, "Pick", items(2));
    expect(t.shown()).toContain("   > Item 1");
    expect(t.shown()).toContain("up/down move");
    await t.press("enter");
    await answer;
  });

  test.each([
    ["q", 0],
    ["ctrl-c", 130],
  ])("%s quits with %p", async (key, exit) => {
    open();
    const answer = select(t.io, "Pick", items(2));
    const caught = answer.catch((error) => error);
    await t.press(key);
    expect(await caught).toMatchObject({ exit });
  });

  test("the end of the input quits, then and at every later prompt", async () => {
    open();
    const first = select(t.io, "Pick", items(2)).catch((error) => error);
    t.stdin.end();
    expect(await first).toMatchObject({ exit: 0 });
    expect(await text(t.io, "Name").catch((error) => error)).toMatchObject({ exit: 0 });
  });

  test("a failure while drawing is passed on, not swallowed", async () => {
    open();
    const bad = { get label(): string { throw new Error("boom"); }, value: 1 };
    await expect(select(t.io, "Pick", [bad])).rejects.toThrow("boom");
  });

  test.each([["SIGTERM", 143], ["SIGHUP", 129], ["SIGINT", 130]])("%s restores the terminal and ends with %p", (signal, exit) => {
    open();
    void select(t.io, "Pick", items(2));
    t.proc.emit(signal, signal);
    expect(t.exits).toEqual([exit]);
  });

  test("the process ending restores the terminal", () => {
    open();
    void select(t.io, "Pick", items(2));
    t.proc.emit("exit");
    expect(t.restored()).toBe(true);
  });

  test("a paste chooses nothing", async () => {
    open();
    const answer = select(t.io, "Pick", items(3));
    t.send("q\r\nitem 3\r\n");
    t.send("\u001b[200~q\r\u001b[201~");
    expect(marked()).toBe("Item 1");
    await t.press("enter");
    expect(await answer).toBe(1);
  });
});

describe("text", () => {
  test("is edited in place", async () => {
    open();
    const answer = text(t.io, "Keyword", { help: "What people search for" });
    expect(t.screen.state.cursorShown).toBe(true);
    await t.press("pizxa", "left", "left", "delete", "z", "home", "a ", "end", "é日", "backspace");
    expect(t.shown()).toBe(["   Keyword", "   What people search for", "   ❯ a pizzaé", "", "   enter accept   esc back"].join("\n"));
    expect(t.screen.cursor()).toEqual({ row: 2, column: 13 });
    await t.press("enter");
    expect(await answer).toBe("a pizzaé");
  });

  test("starts with what it is given, and q is a letter", async () => {
    open();
    const answer = text(t.io, "Radius", { initial: "2" });
    await t.press("q", "enter");
    expect(await answer).toBe("2q");
  });

  test("says what is wrong and asks again", async () => {
    open();
    const answer = text(t.io, "Name", { check: (value) => (value ? undefined : "Type a name.") });
    await t.press("  ", "enter");
    expect(t.shown()).toContain("Type a name.");
    await t.press("Bo", "enter");
    expect(await answer).toBe("Bo");
  });

  test.each([
    ["at once", ["pizza\r\nnear me\r\ny\r\n"]],
    ["marked by the terminal", ["\u001b[200~pizza\nnear me\ny\n\u001b[201~"]],
  ])("a paste of several lines %s stays one line and is not accepted", async (_name, chunks) => {
    open();
    let settled = false;
    const answer = text(t.io, "Keyword").finally(() => { settled = true; });
    for (const chunk of chunks) t.send(chunk);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(t.shown()).toContain("❯ pizza near me y");
    await t.press("enter");
    expect(await answer).toBe("pizza near me y");
  });

  test("a line break that comes right after a paste belongs to it", async () => {
    open();
    const answer = text(t.io, "Keyword");
    t.send("pizza");
    t.stdin.write("\r");
    t.stdin.write("pie");
    await t.press("enter");
    expect(await answer).toBe("pizza pie");
  });

  test("a slow window does not split the end of a paste from the rest", async () => {
    open();
    const answer = text(t.io, "Keyword");
    const { write } = t.proc.stderr;
    t.proc.stderr.write = (shown) => { t.spend(40); return write(shown); };
    t.send("pizza");
    t.stdin.write("\r");
    t.stdin.write("pie");
    t.proc.stderr.write = write;
    await t.press("enter");
    expect(await answer).toBe("pizza pie");
  });

  test("a long value scrolls to keep the cursor in sight", async () => {
    open({ columns: 20 });
    const answer = text(t.io, "Name");
    await t.press("abcdefghijklmnopqrstuvwxyz");
    expect(t.shown()).toContain("xyz");
    expect(t.shown().split("\n")).toHaveLength(4);
    await t.press("home");
    expect(t.shown()).toContain("❯ abc");
    await t.press("enter");
    expect(await answer).toBe("abcdefghijklmnopqrstuvwxyz");
  });

  test("esc goes back", async () => {
    open();
    const answer = text(t.io, "Name");
    await t.press("Bo", "esc");
    expect(await answer).toBeUndefined();
  });
});

describe("confirm", () => {
  test.each([
    [["enter"], false],
    [["y"], true],
    [["n"], false],
    [["up", "enter"], true],
    [["esc"], undefined],
  ])("%p gives %p", async (keys, expected) => {
    open();
    const answer = confirm(t.io, "Sure?");
    await t.press(...keys);
    expect(await answer).toBe(expected as boolean);
  });

  test("a paste is no answer", async () => {
    open();
    const answer = confirm(t.io, "Sure?");
    t.send("yes\r");
    await t.press("enter");
    expect(await answer).toBe(false);
  });
});

test("loading shows a line until the work is done, and Ctrl-C quits", async () => {
  open();
  const work = Promise.withResolvers<number>();
  const answer = loading(t.io, "Loading", () => work.promise);
  expect(t.shown()).toBe("   Loading…");
  work.resolve(7);
  expect(await answer).toBe(7);
  expect(t.shown()).toBe("");
  const stopped = loading(t.io, "Loading", () => new Promise(() => {})).catch((error) => error);
  await t.press("ctrl-c");
  expect(await stopped).toMatchObject({ exit: 130 });
});

test("pause waits for enter, but not for pasted ones", async () => {
  open();
  let over = false;
  const waiting = pause(t.io).then(() => { over = true; });
  t.send("\r\r");
  await t.press("x");
  expect(over).toBe(false);
  await t.press("enter");
  await waiting;
});
