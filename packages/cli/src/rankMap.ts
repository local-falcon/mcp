import type { Ctx } from "./commands.js";
import { safeText } from "./output.js";

export type Screen = {
  /** Whether the terminal takes 24-bit colour; otherwise the nearest of its 256 colours is used. */
  truecolor?: boolean;
  /** The width to fit, if known. */
  columns?: number;
  /** Told when the map had to be changed to fit. */
  note?: (text: string) => void;
};

/** A map that would be missing or could put a rank in the wrong place. The message says why. */
export class CannotDraw extends Error {}

const refuse = (why: string): never => {
  throw new CannotDraw(`The map cannot be drawn: ${why}.`);
};

// The colours of the report's own map: rank 1 first, and one for 9 and above.
const RANK_COLORS = ["#1A6600", "#59810A", "#969C15", "#CBB21D", "#FFC826", "#EF9E1E", "#DD7015", "#CC430D", "#BA1604"];
const NOT_FOUND_COLOR = "#9ca3af";
// Darker than "not found", so that the two do not look alike.
const NO_ANSWER_COLOR = "#4b5563";

const AI_PLATFORMS = ["chatgpt", "gemini", "grok", "gaio", "aimode"];
const PLATFORM_NAMES: Record<string, string> = {
  google: "Google Maps",
  apple: "Apple Maps",
  gaio: "Google AI Overviews",
  aimode: "Google AI Mode",
  chatgpt: "ChatGPT",
  gemini: "Gemini",
  grok: "Grok",
};

type Rgb = [number, number, number];

const rgbOf = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;

const CUBE = [0, 95, 135, 175, 215, 255];
// The 256-colour palette from 16 on, which terminals do not restyle: a colour cube, then grays.
const PALETTE: Rgb[] = [
  ...CUBE.flatMap((r) => CUBE.flatMap((g) => CUBE.map((b): Rgb => [r, g, b]))),
  ...Array.from({ length: 24 }, (_, i): Rgb => [8 + i * 10, 8 + i * 10, 8 + i * 10]),
];

function nearest(rgb: Rgb): number {
  const distance = (other: Rgb) => other.reduce((sum, value, i) => sum + (value - rgb[i]) ** 2, 0);
  return PALETTE.reduce((best, color, i) => (distance(color) < distance(PALETTE[best]) ? i : best), 0);
}

/** Whether white text has more contrast than black on a colour, by the WCAG measure. */
function whiteReads(rgb: Rgb): boolean {
  const [r, g, b] = rgb.map((value) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return 1.05 / (luminance + 0.05) > (luminance + 0.05) / 0.05;
}

function paint(hex: string, text: string, truecolor?: boolean): string {
  const exact = rgbOf(hex);
  const index = nearest(exact);
  const shown = truecolor ? exact : PALETTE[index];
  const background = truecolor ? `2;${exact.join(";")}` : `5;${index + 16}`;
  const white = whiteReads(shown);
  const foreground = truecolor ? `2;${white ? "255;255;255" : "0;0;0"}` : `5;${white ? 231 : 16}`;
  return `\u001b[48;${background}m\u001b[38;${foreground}m${text}\u001b[0m`;
}

/** A platform's name as the report's own map reads it: lower case, without "_" and "-". */
const platformId = (platform: unknown) => line(platform).toLowerCase().replace(/[_-]/g, "");

/** An AI platform can give no answer at a point, which says nothing about the business. */
const unanswered = (point: any) => !(point?.has_ai != null ? Boolean(point.has_ai) : point?.scrape !== false);

/** Three characters with the label in the middle. */
const centred = (label: string) => label.padStart(label.length + Math.ceil((3 - label.length) / 2)).padEnd(3);

/** Text from a report, made safe to print on one line. Anything but text or a number is left out. */
const line = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? safeText(String(value)).replace(/[\t\n]+/g, " ").trim() : "";

/**
 * The rank of the business at a point, by the same rule as the report's own map: the point's
 * rank, or else that of the result with the business's identifier. An AI platform has its own.
 */
function rankAt(point: any, target: unknown): number | undefined {
  const own = Number(point?.rank);
  if (own > 0) return own;
  const results = target && Array.isArray(point?.results) ? point.results : [];
  const rank = Number(results.find((result: any) => result?.place_id === target)?.rank);
  return rank > 0 ? rank : undefined;
}

type Placed = { point: unknown; lat: number; lng: number };

const degrees = (value: unknown) =>
  typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : NaN;

const spread = (values: number[]) => Math.max(...values) - Math.min(...values);

/**
 * Rows from north to south, each from west to east. Points without positions, as in a brand
 * scan, keep the order they came in. Coordinates within a row or column can differ a little,
 * so rows are taken by position in the sorted order and then checked to be rows.
 */
function arrange(points: unknown, size: unknown): { rows: unknown[][]; positioned: boolean } {
  if (!Array.isArray(points) || !points.length) return refuse("the report has no grid points");
  const n = Number(size);
  if (!(Number.isInteger(n) && n >= 2)) return refuse("the report does not give its grid size");
  if (points.length !== n * n) return refuse(`the report has ${points.length} grid points, not ${n} x ${n}`);
  const rowsOf = <T>(all: T[]) => Array.from({ length: n }, (_, y) => all.slice(y * n, (y + 1) * n));

  const placed: Placed[] = points.map((point) => ({ point, lat: degrees(point?.lat), lng: degrees(point?.lng) }));
  const atZero = placed.filter((p) => Math.abs(p.lat) < 0.01 && Math.abs(p.lng) < 0.01).length;
  if (atZero === placed.length) return { rows: rowsOf(points), positioned: false };
  if (atZero || placed.some((p) => !Number.isFinite(p.lat) || !Number.isFinite(p.lng))) {
    return refuse("some grid points have no position");
  }
  // A grid across the date line has longitudes near both 180 and -180.
  if (spread(placed.map((p) => p.lng)) > 180) for (const p of placed) if (p.lng < 0) p.lng += 360;

  const rows = rowsOf(placed.sort((a, b) => b.lat - a.lat));
  rows.forEach((row) => row.sort((a, b) => a.lng - b.lng));
  // Each row must be further from the next than its own points are from each other, and have
  // its points apart at something like even steps. A repeated or missing point breaks one of these.
  const heights = rows.map((row) => spread(row.map((p) => p.lat)));
  const apart = rows.every((row, y) => {
    const below = rows[y + 1];
    const clear = !below || Math.min(...row.map((p) => p.lat)) - Math.max(...below.map((p) => p.lat)) > Math.max(heights[y], heights[y + 1]);
    const step = (row[n - 1].lng - row[0].lng) / (n - 1);
    return clear && step > 0 && row.every((p, x) => !x || p.lng - row[x - 1].lng > step / 2);
  });
  if (!apart) return refuse("the grid points do not form rows and columns");
  return { rows: rows.map((row) => row.map((p) => p.point)), positioned: true };
}

/** The scan's name, settings and figures, above the map. */
function heading(report: any, size: number, color: boolean): string[] {
  const bold = (text: string) => (color && text ? `\u001b[1m${text}\u001b[0m` : text);
  const keyword = line(report.keyword);
  const platform = platformId(report.platform);
  const radius = line(report.radius);
  const title = [line(report.location?.name) || line(report.brand?.name), keyword && `"${keyword}"`].filter(Boolean).join(" · ");
  const settings = [
    PLATFORM_NAMES[platform] ?? line(report.platform),
    line(report.date),
    `${size}x${size} grid`,
    radius && `${[radius, line(report.measurement)].filter(Boolean).join(" ")} radius`,
  ];
  // SoLV is a figure of map scans and SAIV of AI scans; neither stands in for the other.
  const share = AI_PLATFORMS.includes(platform) ? (["SAIV", report.saiv] as const) : (["SoLV", report.solv] as const);
  const figures = [["ARP", report.arp] as const, ["ATRP", report.atrp] as const, share].flatMap(([name, value]) => {
    const text = line(value);
    const percent = name === share[0] && !text.endsWith("%") ? "%" : "";
    return text ? [`${name} ${bold(text + percent)}`] : [];
  });
  const top = [bold(title), settings.filter(Boolean).join(" · ")].filter(Boolean);
  return figures.length ? [...top, "", figures.join("   ")] : top;
}

/**
 * A scan report as a heading, its grid of ranks, a legend and its link. It is a CannotDraw when the
 * grid cannot be shown truthfully or does not fit the width.
 */
export function rankMap(report: any, color: boolean, screen: Screen = {}): string {
  const { rows, positioned } = arrange(report?.data_points, report?.grid_size);
  const size = rows.length;
  const spaced = 4 * size - 1;
  const closed = 3 * size;
  // Some terminals give their width as 0, which says nothing about it.
  const columns = screen.columns || spaced;
  // Closed up, only the colours keep one rank apart from the next.
  const least = color ? closed : spaced;
  if (columns < least) throw new CannotDraw(`The map cannot be drawn in a window narrower than ${least} columns.`);
  if (columns < spaced) screen.note?.(`The window is too narrow for ${spaced} columns, so the map's columns are closed up.`);
  const gap = columns < spaced ? "" : " ";

  const cell = (label: string, hex: string) => (color ? paint(hex, centred(label), screen.truecolor) : centred(label));
  const colorOf = (rank: number) => RANK_COLORS[Math.min(Math.round(rank), 9) - 1] ?? RANK_COLORS[0];
  const target = report.ai_place_id || report.place_id;
  const ai = AI_PLATFORMS.includes(platformId(report.platform));
  let silent = false;
  const grid = rows.map((row) => {
    const cells = row.map((point) => {
      if (ai && unanswered(point)) {
        silent = true;
        return cell("-", NO_ANSWER_COLOR);
      }
      const rank = rankAt(point, target);
      if (rank === undefined) return cell("·", NOT_FOUND_COLOR);
      // As on the report's own map, only a map scan stops counting at 20.
      return cell(!ai && rank >= 20 ? "20+" : String(rank), colorOf(rank));
    });
    const text = cells.join(gap);
    return color ? text : text.trimEnd();
  });

  const swatches = () => RANK_COLORS.map((hex, i) => cell(i === 8 ? "9+" : String(i + 1), hex)).join(" ");
  const noAnswer = silent ? [`${cell("-", NO_ANSWER_COLOR).trim()} no AI answer`] : [];
  const marks = color
    ? [`Rank ${swatches()}  ${cell("·", NOT_FOUND_COLOR)} not found`, ...noAnswer]
    : [`Rank at each point: · not found`, ...noAnswer, ...(ai ? [] : ["20+ is 20th or lower"])];
  const legend = [...marks, ...(positioned ? ["north is up"] : [])].join(" · ");
  const link = line(report.public_url);
  const unplaced = positioned ? [] : ["These points have no positions, so they are listed in the order given."];

  return `${[...heading(report, size, color), "", ...unplaced, ...grid, "", legend, ...(link ? [link] : [])].join("\n")}\n`;
}

/**
 * What `emit` draws for a scan report. When the map cannot be drawn it says why and gives
 * nothing, so that the report is printed as it would be without one.
 */
export function mapView({ io, opts }: Ctx, report: unknown): () => string | undefined {
  return () => {
    // A file gets the map without colour, whatever the width of the window.
    const toFile = opts.out !== undefined;
    try {
      return rankMap(report, io.color && !toFile, {
        truecolor: /^(truecolor|24bit)$/i.test(io.env.COLORTERM ?? "") || Boolean(io.env.WT_SESSION),
        columns: toFile ? undefined : io.columns,
        note: (text) => io.err(`${text}\n`),
      });
    } catch (error) {
      const why = error instanceof CannotDraw ? error.message : "The map could not be drawn.";
      io.err(`${why} The report is shown instead.\n`);
    }
  };
}

/** The report without what was asked for only to draw its map. */
export function withoutGrid({ data_points: _points, ai_place_id: _aiPlaceId, ...report }: any): object {
  return report;
}
