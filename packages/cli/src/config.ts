import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Io } from "./commands.js";
import { CliError, EXIT, hideKey } from "./errors.js";
import { renameFile } from "./files.js";

export const KEY_VARIABLE = "LOCAL_FALCON_API_KEY";

export function configPath(io: Io): string {
  return join(io.home, ".localfalcon", "config.json");
}

/** The key in some text, or nothing if it is not one run of printable characters. No failure will show it. */
export function parseKey(text: string): string | undefined {
  const key = text.trim();
  if (!/^[\x21-\x7E]+$/.test(key)) return undefined;
  hideKey(key);
  return key;
}

export function hasEnvironmentKey(io: Io): boolean {
  return Boolean(io.env[KEY_VARIABLE]?.trim());
}

/** The key to use. The environment variable wins over the stored key. */
export function getApiKey(io: Io): { key: string; from: "environment" | "file" } {
  if (hasEnvironmentKey(io)) {
    const key = parseKey(io.env[KEY_VARIABLE]!);
    if (!key) throw new CliError(`${KEY_VARIABLE} does not hold a valid API key.`, EXIT.signIn);
    return { key, from: "environment" };
  }

  const path = configPath(io);
  const signIn = `Run "localfalcon auth login", or set ${KEY_VARIABLE}.`;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    const problem = code === "ENOENT" ? "Not signed in." : `Not signed in: ${path} could not be read (${code}).`;
    throw new CliError(`${problem} ${signIn}`, EXIT.signIn);
  }
  let stored: unknown;
  try {
    stored = JSON.parse(text)?.apiKey;
  } catch {
    // The parser's message can quote the file, so it is not passed on.
  }
  const key = typeof stored === "string" ? parseKey(stored) : undefined;
  if (!key) throw new CliError(`Not signed in: ${path} is damaged or has no API key. ${signIn}`, EXIT.signIn);
  return { key, from: "file" };
}

/** The folder for what this tool keeps, which only the user can read. It is created if it is not there. */
export function privateFolder(io: Io): string {
  const folder = join(configPath(io), "..");
  // The modes have no effect on Windows, where the user's profile folder decides who can read them.
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  return folder;
}

/** Stores a key that has already been checked. Only the user can read the folder and the file. */
export function saveApiKey(io: Io, key: string): void {
  const path = configPath(io);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    privateFolder(io);
    // A new file takes the place of an older one, so wider permissions on that are not kept.
    writeFileSync(temporary, `${JSON.stringify({ apiKey: key }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameFile(temporary, path);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // A failure to clean up must not replace the reason the save failed.
    }
    throw new CliError(`The API key could not be saved in ${path} (${(error as NodeJS.ErrnoException).code}).`, EXIT.apiFailure);
  }
}

/** Deletes the stored key. Returns false if there was none. */
export function deleteApiKey(io: Io): boolean {
  const path = configPath(io);
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return false;
    throw new CliError(`${path} could not be deleted (${code}). It may still hold your API key.`, EXIT.apiFailure);
  }
}
