import { describe, expect, test } from "bun:test";
import { cells, cut } from "./width.js";

describe("width", () => {
  test.each([
    ["pizza", 5],
    ["日本", 4],
    ["ｶﾌｪ", 3],
    ["e\u0301", 1],
    ["☕", 2],
    ["❤\ufe0f", 2],
    ["한국", 4],
    ["\u001b[31mred\u001b[0m", 3],
  ])("%p takes %p columns", (text, width) => {
    expect(cells(text)).toBe(width);
  });

  test("a line that fits is not changed", () => {
    expect(cut("日本", 4)).toBe("日本");
  });

  test("a line is cut by what it shows, never through a wide character", () => {
    expect(cut("日本語", 4)).toBe("日…");
    expect(cut("abcdef", 4)).toBe("abc…");
  });

  test("colour takes no width and is ended where the line is cut", () => {
    expect(cut("\u001b[31mabcdef\u001b[0m", 4)).toBe("\u001b[31mabc…\u001b[0m");
  });
});
