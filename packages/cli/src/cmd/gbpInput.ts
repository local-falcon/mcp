import type { Ctx } from "../commands.js";
import { clean } from "./gbpState.js";
import { isDate, readFileFields, usage } from "./shared.js";

// What a person would not see in the preview, and so could not approve: control characters other than tab and
// newline, and characters that are not drawn or that reorder text.
const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u2800\p{Cf}\p{Default_Ignorable_Code_Point}]/u;

const JOINED = "\\p{scx=Arabic}\\p{scx=Syriac}\\p{scx=Devanagari}\\p{scx=Bengali}\\p{scx=Gurmukhi}\\p{scx=Gujarati}\\p{scx=Oriya}\\p{scx=Tamil}\\p{scx=Telugu}\\p{scx=Kannada}\\p{scx=Malayalam}\\p{scx=Sinhala}";
// The same kinds of characters where the writing needs them: they change how what is next to them is drawn.
const NEEDED = new RegExp(
  [
    // Emoji: the emoji or text form, keycaps, several joined into one, and the flags of England, Scotland and Wales.
    "(?<=\\p{Extended_Pictographic})[\\ufe0e\\ufe0f]",
    "(?<=[\\d#*])\\ufe0f(?=\\u20e3)",
    "(?<=\\p{Extended_Pictographic}[\\ufe0f\\p{Emoji_Modifier}]?)\\u200d(?=\\p{Extended_Pictographic})",
    "(?<=\\u{1f3f4})\\u{e0067}\\u{e0062}(?:\\u{e0065}\\u{e006e}\\u{e0067}|\\u{e0073}\\u{e0063}\\u{e0074}|\\u{e0077}\\u{e006c}\\u{e0073})\\u{e007f}",
    // One joiner after a letter or mark of a script that uses them, as in Persian, Hindi and Malayalam.
    // Some marks are shared with other scripts, so the letter that they are on decides.
    `(?<=(?=\\p{L})[${JOINED}]\\p{M}*)[\\u200c\\u200d]`,
    // A Persian ending on a Latin word or a number.
    "(?<=\\p{Script=Latin}\\p{M}*|\\p{N})\\u200c(?=(?=\\p{L})\\p{Script=Arabic})",
    // Forms of one Chinese or Japanese character.
    "(?<=\\p{Script=Han})[\\ufe00-\\ufe02\\u{e0100}-\\u{e01ef}]",
  ].join("|"),
  "gu",
);

export const ELSEWHERE = "Do that in Google or in the Local Falcon web app.";

/** A text to be published. Its length is counted in characters. */
export function textValue(value: unknown, label: string, most?: number): string {
  if (value === undefined) throw usage(`${label} is required.`);
  if (value !== null && typeof value !== "string") throw usage(`${label} must be text.`);
  const text = clean(value ?? "");
  if (!text) throw usage(`${label} is empty. Emptying a field is not possible here. ${ELSEWHERE}`);
  if (UNSEEN.test(text.replace(NEEDED, ""))) throw usage(`${label} has characters that cannot be seen, so they could not be shown for approval. Take them out.`);
  const length = [...text].length;
  if (most !== undefined && length > most) throw usage(`${label} has ${length} characters. The most is ${most}.`);
  return text;
}

export function linkValue(value: unknown, label: string): string {
  const text = textValue(value, label);
  if (!/^https:\/\/[^\s/]/i.test(text) || /\s/.test(text) || !URL.canParse(text)) throw usage(`${label} must be an https address.`);
  return text;
}

export function phoneValue(value: unknown, label: string): string {
  const text = textValue(value, label);
  if (!/^[+\d(][\d\s().\/-]*$/.test(text) || text.replace(/\D/g, "").length < 3) throw usage(`${label} must be a phone number.`);
  return text;
}

export function choiceValue(value: unknown, label: string, choices: string[]): string {
  const text = textValue(value, label);
  if (!choices.includes(text)) throw usage(`${label} must be one of: ${choices.join(", ")}.`);
  return text;
}

export function dateValue(value: unknown, label: string): string {
  const text = textValue(value, label);
  if (!isDate(text)) throw usage(`${label} must be a date written as YYYY-MM-DD.`);
  return text;
}

/** A time of day as HH:MM. 24:00 is the end of a day. */
export function timeValue(value: unknown, label: string): string {
  const text = textValue(value, label).padStart(5, "0");
  if (!/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/.test(text)) throw usage(`${label} must be a time written as HH:MM, from 00:00 to 24:00.`);
  return text;
}

/** An object with none but these names, and at least one of them. */
export function objectValue(value: unknown, label: string, names: string[]): Record<string, unknown> {
  if (value === undefined) throw usage(`${label} is required.`);
  if (value === null || (typeof value === "object" && !Object.keys(value).length)) {
    throw usage(`${label} is empty. Emptying a field is not possible here. ${ELSEWHERE}`);
  }
  if (typeof value !== "object" || Array.isArray(value)) throw usage(`${label} must be an object with: ${names.join(", ")}.`);
  const unknown = Object.keys(value).filter((name) => !names.includes(name));
  if (unknown.length) throw usage(`${label} has unknown names: ${unknown.join(", ")}. Use: ${names.join(", ")}.`);
  return value as Record<string, unknown>;
}

export function listValue<T>(value: unknown, label: string, read: (entry: unknown, label: string) => T): T[] {
  if (value === null || (Array.isArray(value) && !value.length)) {
    throw usage(`${label} is empty. Emptying a list is not possible here. ${ELSEWHERE}`);
  }
  if (!Array.isArray(value)) throw usage(`${label} must be a list.`);
  return value.map((entry, i) => read(entry, `${label}, entry ${i + 1}`));
}

/** The fields given with --file, or with the options that stand for them. `label` says where one came from. */
export async function readFields(
  { opts }: Ctx,
  names: string[],
  options: Record<string, string>,
  fromOptions: () => Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const used = Object.values(options).filter((option) => opts[option] !== undefined);
  if (opts.file !== undefined) {
    if (used.length) throw usage(`--file cannot be combined with ${used.map((option) => `--${option}`).join(", ")}.`);
    const given = await readFileFields(opts.file as string, names);
    if (!Object.keys(given).length) throw usage(`--file has nothing in it. Use: ${names.join(", ")}.`);
    return given;
  }
  if (!used.length) throw usage(`Give --file${Object.values(options).map((option) => `, --${option}`).join("")}.`.replace(/, (--\S+)\.$/, " or $1."));
  return fromOptions();
}
