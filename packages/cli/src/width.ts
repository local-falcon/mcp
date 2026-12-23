const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const STYLE = /(\u001b\[[\d;]*m)/;

// Marks that are drawn on the character before them, and characters that are not drawn.
const NO_WIDTH = /[\p{Mn}\p{Me}\p{Cf}\p{Cc}\u1160-\u11ff]/u;
// The East Asian blocks whose characters take two columns, and symbols shown as emoji.
const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]|(?![\u{1f1e6}-\u{1f1ff}])\p{Emoji_Presentation}/u;

/** The characters of some text as a reader counts them. */
export const graphemes = (text: string): string[] => Array.from(segmenter.segment(text), (part) => part.segment);

function plainCells(text: string): number {
  let width = 0;
  for (const char of text) {
    // U+FE0F asks for the emoji form of the character before it, which is wide.
    if (char === "\ufe0f") width += 1;
    else if (!NO_WIDTH.test(char)) width += WIDE.test(char) ? 2 : 1;
  }
  return width;
}

/** How many columns a line takes in a terminal. Colours take none. */
export const cells = (line: string): number => plainCells(line.split(STYLE).filter((_, i) => i % 2 === 0).join(""));

/** A line that takes at most `max` columns, ending in "…" where something was cut. */
export function cut(line: string, max: number): string {
  if (cells(line) <= max) return line;
  let kept = "";
  let room = max - 1;
  const parts = line.split(STYLE);
  for (const [i, part] of parts.entries()) {
    if (i % 2) {
      kept += part;
      continue;
    }
    for (const mark of graphemes(part)) {
      room -= plainCells(mark);
      if (room < 0) return `${kept}${max > 0 ? "…" : ""}${parts.length > 1 ? "\u001b[0m" : ""}`;
      kept += mark;
    }
  }
  return kept;
}
