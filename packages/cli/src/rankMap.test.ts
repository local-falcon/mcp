import { describe, expect, test } from "bun:test";
import { CannotDraw, rankMap } from "./rankMap.js";

const ESC = "\u001b";

/** A grid written as it should appear: north first, west to east. Latitudes and longitudes drift as the API's do. */
function gridOf(ranks: (number | false)[][]) {
  return ranks.flatMap((row, y) =>
    row.map((rank, x) => ({
      lat: (40.75 - y * 0.02 + x * 0.0000003).toFixed(7),
      lng: (-74.05 + x * 0.03 + y * 0.0000007).toFixed(7),
      rank,
    })),
  );
}
const shuffled = <T>(items: T[]) => items.map((_, i) => items[(i * 5 + 3) % items.length]);

const RANKS: (number | false)[][] = [[1, 2, 3], [4, false, 12], [19, 20, 9]];
const report = (over: object = {}) => ({
  report_key: "1a2b3c4d5e6f7a8",
  date: "12/01/2026",
  keyword: "pizza",
  platform: "google",
  location: { name: "Corner Pizza" },
  grid_size: "3",
  radius: "2",
  measurement: "mi",
  arp: "3.10",
  atrp: "5.20",
  solv: "41.00",
  data_points: gridOf(RANKS),
  ...over,
});

/** The rows of the map: the lines made of nothing but cells. */
const rows = (view: string) => view.split("\n").filter((line) => /^(\s|\d|\+|·|-)+$/.test(line) && line.trim());
const cells = (view: string) => rows(view).map((line) => line.trim().split(/\s+/));
const EXPECTED = [["1", "2", "3"], ["4", "·", "12"], ["19", "20+", "9"]];

describe("the grid", () => {
  test("is north at the top and west at the left, in whatever order the points arrive", () => {
    const points = gridOf(RANKS);
    expect(points).not.toEqual(shuffled(points));
    for (const data_points of [points, shuffled(points), [...points].reverse()]) {
      expect(cells(rankMap(report({ data_points }), false))).toEqual(EXPECTED);
    }
  });

  test("lines up in columns four characters apart", () => {
    expect(rows(rankMap(report(), false))).toEqual([" 1   2   3", " 4   ·   12", " 19 20+  9"]);
  });

  test("works across the date line", () => {
    const data_points = gridOf(RANKS).map((p, i) => ({ ...p, lng: ["179.98", "180.00", "-179.98"][i % 3] }));
    expect(cells(rankMap(report({ data_points: shuffled(data_points) }), false))).toEqual(EXPECTED);
  });
});

describe("the heading and legend", () => {
  test("name the business, keyword, platform, date, grid, radius and metrics, without escape codes", () => {
    const view = rankMap(report(), false);
    expect(view).not.toContain(ESC);
    for (const text of ["Corner Pizza", "pizza", "Google Maps", "12/01/2026", "3x3 grid", "2 mi radius", "ARP 3.10", "ATRP 5.20", "SoLV 41.00%"]) {
      expect(view).toContain(text);
    }
    expect(view).not.toContain("SAIV");
    expect(view.trimEnd().split("\n").at(-1)).toContain("not found");
  });

  test("an AI scan has SAIV and never SoLV, and a map scan the reverse", () => {
    const ai = rankMap(report({ platform: "chatgpt", saiv: "12.50" }), false);
    expect(ai).toContain("SAIV 12.50%");
    expect(ai).not.toContain("SoLV");
    expect(rankMap(report({ solv: undefined, saiv: "12.50" }), false)).not.toMatch(/SoLV|SAIV/);
  });

  test("a brand stands in for a location, and metrics the report lacks are left out", () => {
    const view = rankMap(report({ location: undefined, brand: { name: "Acme" }, arp: undefined, atrp: false }), false);
    expect(view).toContain("Acme");
    expect(view).not.toMatch(/ARP|ATRP|undefined|false/);
  });

  test("text from the report cannot control the terminal", () => {
    const view = rankMap(report({ keyword: "pi\u001b[2Jzza\r\n", location: { name: "Corner\u202e\u0007 Pizza" } }), false);
    expect(view).not.toMatch(/[\u001b\r\u0007\u202e]/);
    expect(view).toContain("pi[2Jzza");
    expect(view).toContain("Corner Pizza");
  });
});

describe("AI ranks", () => {
  const points = (rank: number | false, results: object[]) => gridOf([[rank, rank], [rank, rank]]).map((p) => ({ ...p, results }));
  const ai = (data_points: object[], over: object = {}) =>
    rankMap(report({ platform: "gemini", grid_size: 2, ai_place_id: "ai-1", place_id: "g-1", data_points, ...over }), false);
  const results = [{ place_id: "g-1", rank: 8 }, { place_id: "ai-1", rank: 3 }];

  test("come from the result that matches the AI's identifier", () => {
    expect(cells(ai(points(false, results)))).toEqual([["3", "3"], ["3", "3"]]);
  });

  test("come from the place ID without one, and from the point's own rank when it has one", () => {
    expect(cells(ai(points(false, results), { ai_place_id: undefined }))[0]).toEqual(["8", "8"]);
    expect(cells(ai(points(5, results)))[0]).toEqual(["5", "5"]);
  });

  test("are not found when nothing matches", () => {
    expect(cells(ai(points(false, [{ place_id: "other", rank: 1 }])))[0]).toEqual(["·", "·"]);
  });
});

describe("high ranks", () => {
  const data_points = gridOf([[19, 20], [21, 120]]);

  test("a map scan gives 20 and below as 20+, and says what that means", () => {
    const view = rankMap(report({ grid_size: 2, data_points }), false);
    expect(cells(view)).toEqual([["19", "20+"], ["20+", "20+"]]);
    expect(view).toContain("20+ is 20th or lower");
  });

  test("an AI scan gives the number", () => {
    const view = rankMap(report({ platform: "chatgpt", grid_size: 2, data_points }), false);
    expect(cells(view)).toEqual([["19", "20"], ["21", "120"]]);
    expect(view).not.toContain("20+");
  });
});

describe("points with no AI answer", () => {
  const data_points = gridOf([[3, 3], [3, false]]).map((p, i) => ({ ...p, ...[{ has_ai: false }, { scrape: false }, { has_ai: true, scrape: false }, { scrape: "text" }][i] }));
  const view = (platform: string, color = false) => rankMap(report({ platform, grid_size: 2, data_points }), color, { truecolor: true });

  test("show a dash on an AI scan, whatever their rank, and the legend says why", () => {
    expect(cells(view("gaio"))).toEqual([["-", "-"], ["3", "·"]]);
    expect(view("gaio").trimEnd().split("\n").at(-1)).toContain("- no AI answer");
    expect(view("gaio", true)).toContain("\u001b[48;2;75;85;99m\u001b[38;2;255;255;255m - \u001b[0m");
    expect(view("gaio", true)).toContain("no AI answer");
  });

  test("do not arise on a map scan", () => {
    expect(cells(view("google"))).toEqual([["3", "3"], ["3", "·"]]);
    expect(view("google")).not.toContain("no AI answer");
  });

  test("are not in the legend when every point has an answer", () => {
    expect(rankMap(report({ platform: "gaio" }), false)).not.toContain("no AI answer");
  });
});

describe("the platform", () => {
  test.each([["AI_Mode", "Google AI Mode"], ["ai-mode", "Google AI Mode"], ["ChatGPT", "ChatGPT"], ["G_AIO", "Google AI Overviews"]])(
    "%s is read as %s",
    (platform, name) => {
      const view = rankMap(report({ platform, saiv: "12.50" }), false);
      expect(view).toContain(name);
      expect(view).toContain("SAIV 12.50%");
      expect(view).not.toContain("SoLV");
    },
  );
});

describe("the report's link", () => {
  const url = "https://www.localfalcon.com/reports/view/1a2b3c4d5e6f7a8";

  test("is the last line, made safe", () => {
    const view = rankMap(report({ public_url: `${url}\u001b[2J\n` }), false);
    expect(view.endsWith(`\n${url}[2J\n`)).toBe(true);
  });

  test("is left out when the report has none", () => {
    expect(rankMap(report({ public_url: false }), false).trimEnd().split("\n").at(-1)).toContain("north is up");
  });
});

describe("colour", () => {
  const one = (rank: number | false, truecolor: boolean) =>
    rankMap(report({ grid_size: 2, data_points: gridOf([[rank, rank], [rank, rank]]) }), true, { truecolor })
      .split("\n").find((line) => line.startsWith(`${ESC}[48;`))!;
  const cell = (background: string, foreground: string, text: string) => `${ESC}[48;${background}m${ESC}[38;${foreground}m${text}${ESC}[0m`;
  const WHITE = "2;255;255;255";
  const BLACK = "2;0;0;0";

  test.each<[number | false, string, string, string]>([
    [1, "2;26;102;0", WHITE, " 1 "],
    [2, "2;89;129;10", WHITE, " 2 "],
    [3, "2;150;156;21", BLACK, " 3 "],
    [4, "2;203;178;29", BLACK, " 4 "],
    [5, "2;255;200;38", BLACK, " 5 "],
    [6, "2;239;158;30", BLACK, " 6 "],
    [7, "2;221;112;21", BLACK, " 7 "],
    [8, "2;204;67;13", WHITE, " 8 "],
    [9, "2;186;22;4", WHITE, " 9 "],
    [15, "2;186;22;4", WHITE, " 15"],
    [19, "2;186;22;4", WHITE, " 19"],
    [20, "2;186;22;4", WHITE, "20+"],
    [25, "2;186;22;4", WHITE, "20+"],
    [false, "2;156;163;175", BLACK, " · "],
  ])("rank %p has its colour and readable text", (rank, background, foreground, text) => {
    expect(one(rank, true)).toBe(`${cell(background, foreground, text)} ${cell(background, foreground, text)}`);
  });

  test("uses the nearest of 256 colours without 24-bit colour", () => {
    expect(one(1, false)).toStartWith(cell("5;22", "5;231", " 1 "));
    expect(one(5, false)).toStartWith(cell("5;220", "5;16", " 5 "));
    expect(one(false, false)).toStartWith(cell("5;248", "5;16", " · "));
  });
});

describe("a grid that cannot be placed", () => {
  const zero = (ranks: (number | false)[][]) => gridOf(ranks).map((p) => ({ ...p, lat: "0", lng: "0.0000000" }));

  test("points without positions are listed in the order given, and say so", () => {
    const view = rankMap(report({ data_points: zero(RANKS) }), false);
    expect(cells(view)).toEqual(EXPECTED);
    expect(view).toContain("order given");
    expect(view).not.toMatch(/north/i);
  });

  test.each<[string, object]>([
    ["no points", { data_points: undefined }],
    ["too few points", { data_points: gridOf(RANKS).slice(1) }],
    ["a grid size that does not match", { grid_size: 5 }],
    ["no grid size", { grid_size: undefined }],
    ["too few points without positions", { data_points: zero(RANKS).slice(1) }],
    ["a point without coordinates", { data_points: gridOf(RANKS).map((p, i) => (i ? p : { rank: 1 })) }],
    ["one point at 0,0", { data_points: gridOf(RANKS).map((p, i) => (i ? p : { ...p, lat: "0", lng: "0" })) }],
    ["a point twice and another missing", { data_points: gridOf(RANKS).map((p, i, all) => (i === 1 ? all[0] : p)) }],
    ["a point of one row in place of another's", { data_points: gridOf(RANKS).map((p, i, all) => (i === 3 ? all[0] : p)) }],
  ])("%s is refused", (_name, over) => {
    expect(() => rankMap(report(over), false)).toThrow(CannotDraw);
  });
});

describe("a narrow window", () => {
  const notes: string[] = [];
  const at = (columns: number | undefined, color = false) => {
    notes.length = 0;
    return rankMap(report(), color, { columns, note: (text) => notes.push(text) }).replace(/\u001b\[[\d;]*m/g, "");
  };

  test("a window as wide as the map, or of unknown width, has spaced columns", () => {
    for (const columns of [11, 80, 0, undefined]) {
      expect(rows(at(columns))[0]).toBe(" 1   2   3");
      expect(notes).toEqual([]);
    }
  });

  test("a narrower one closes them up in colour, and says so in one line", () => {
    expect(rows(at(10, true)).map((row) => row.trimEnd())).toEqual([" 1  2  3", " 4  ·  12", " 1920+ 9"]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).not.toContain("\n");
  });

  test("one too narrow for that, or for spaced columns without colour, is refused", () => {
    expect(() => at(8, true)).toThrow(CannotDraw);
    expect(() => at(10)).toThrow("narrower than 11 columns");
  });
});
