import { safeText } from "./output.js";

const PLAIN = /^[A-Za-z0-9_./:-]+$/;

/** PowerShell passes a word that reads as a number on as that number, which can be written differently. */
const changedNumber = (word: string) => /^[+-]?\.?\d[\d.]*(e[+-]?\d+|x[\da-f]+)?[a-z]{0,3}$/i.test(word) && String(Number(word)) !== word;

/**
 * Words that do not arrive whole on Windows, however they are quoted. The tool can be started by a batch
 * file there, and that acts on some characters again. Windows PowerShell also drops double quotes and
 * empty words, and lets a backslash at the end of a word with spaces swallow what follows.
 */
const broken = (word: string) => !word || /["&|<>^%\n]/.test(word) || /\s.*\\$/.test(word);

function quote(word: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return PLAIN.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
  if (PLAIN.test(word) && word !== "--" && !changedNumber(word)) return word;
  // PowerShell also takes the curved marks as quotes.
  return `'${word.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
}

/**
 * The command that does the same, written for PowerShell on Windows and for a POSIX shell elsewhere.
 * It is undefined when no way of writing it would be safe to paste.
 */
export function commandLine(argv: string[], platform: NodeJS.Platform = process.platform): string | undefined {
  const words = argv.map(safeText);
  if (platform === "win32" && words.some(broken)) return undefined;
  return ["localfalcon", ...words.map((word) => quote(word, platform))].join(" ");
}

/** A command to suggest that also works without its values, which can come from anyone. Without a safe way to write them they are left out. */
export const suggestion = (command: string, ...values: string[]): string =>
  commandLine([...command.split(" "), ...values]) ?? `localfalcon ${command}`;

/** The same for a command that is nothing without its values. It is then named in words, with `what` for the values. */
export const neededCommand = (command: string, what: string, values: string[], platform?: NodeJS.Platform): string =>
  commandLine([...command.split(" "), ...values], platform) ?? `the "${command}" command with ${what}`;
