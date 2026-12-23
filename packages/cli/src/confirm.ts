import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants, copyFileSync, linkSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx, Io } from "./commands.js";
import { configPath, privateFolder } from "./config.js";
import { confirm, nothingSent } from "./credits.js";
import { CliError, EXIT } from "./errors.js";
import { renameFile } from "./files.js";
import { emit } from "./output.js";
import { personPresent } from "./person.js";
import type { Interrupt } from "./wait.js";

/** One change to a field, as it is shown. */
export type Change = { field: string; now: string | null; next: string };

/** Everything an approval is for: what was shown, and what will be sent. */
export type Edit = {
  action: string;
  business: { place_id: string; name: string; address: string | null };
  /** The review or post. */
  target?: string;
  /** What is shown next to the changes, such as the review that is replied to. */
  about: [label: string, value: string][];
  changes: Change[];
  send: object;
};

const LASTS_MS = 10 * 60_000;
/** How long the use of a code is remembered after it expires, in case the clock is set back. */
const REMEMBERED_MS = 24 * 3_600_000;
const CODE = /^(\d{1,12})\.[0-9a-f]{16}$/;
const SECRET = /^[0-9a-f]{64}$/;
const USED = "confirm-used-";

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
const refuse = (reason: string): never => {
  throw new CliError(`${reason} Nothing was sent.`, EXIT.notRun);
};
const NEW_CODE = "To see the change and get a new code, run the command without --confirm.";
const usedUp = () => refuse(`This code has already been used, so the change may have been made. Check the profile first. ${NEW_CODE}`);

/** JSON with the names in order, so that equal values are always the same text. */
export function stable(value: unknown): string {
  return JSON.stringify(value, (_name, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
}

/** The secret there is, or nothing if it is missing or damaged. */
function readSecret(path: string): string | undefined {
  try {
    const text = readFileSync(path, "utf8").trim();
    return SECRET.test(text) ? text : undefined;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

/** The secret that codes are made with, created the first time. It appears under its name only once it is complete. */
function getSecret(folder: string): string {
  const path = join(folder, "confirm-secret");
  const found = readSecret(path);
  if (found) return found;
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 });
    try {
      linkSync(temporary, path);
    } catch (error) {
      // Some file systems have no links.
      if (errorCode(error) !== "EEXIST") copyFileSync(temporary, path, constants.COPYFILE_EXCL);
    }
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
  const made = readSecret(path);
  if (made) return made;
  // What is there is damaged. Codes made with it cannot be checked any more, which only makes them invalid.
  writeFileSync(temporary, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 });
  try {
    renameFile(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  const replaced = readSecret(path);
  if (!replaced) throw Object.assign(new Error("unreadable"), { code: "unreadable" });
  return replaced;
}

/** The code for an edit: when it expires, and a mark that only this computer can make for this edit and API key. */
function codeFor(secret: string, apiKey: string, expiry: number, edit: Edit): string {
  const account = createHash("sha256").update(apiKey).digest("hex");
  const mark = createHmac("sha256", Buffer.from(secret, "hex")).update(stable({ expiry, account, edit })).digest("hex");
  return `${expiry}.${mark.slice(0, 16)}`;
}

/** Refuses a code for what can be told from it alone, before anything is read. */
export function checkCode(io: Io, code: string): void {
  const [, expiry] = CODE.exec(code) ?? [];
  if (!expiry) return refuse(`This is not a confirmation code. ${NEW_CODE}`);
  try {
    readFileSync(join(configPath(io), "..", USED + code));
  } catch {
    // Not used, or not known to be. Recording its use settles that before anything is sent.
    if (io.now() >= Number(expiry) * 1000) refuse(`This code has expired. ${NEW_CODE}`);
    if (Number(expiry) * 1000 > io.now() + LASTS_MS) refuse(`This code is not valid: it expires later than any code given now. ${NEW_CODE}`);
    return;
  }
  usedUp();
}

/** Removes the records of codes that expired a day ago or more. */
function removeOld(io: Io, folder: string): void {
  try {
    for (const name of readdirSync(folder)) {
      const [, expiry] = name.startsWith(USED) ? (CODE.exec(name.slice(USED.length)) ?? []) : [];
      if (expiry && io.now() >= Number(expiry) * 1000 + REMEMBERED_MS) rmSync(join(folder, name), { force: true });
    }
  } catch {
    // Old records do no harm, so they must not keep an edit from being sent.
  }
}

/** Records that a code is used. Of two runs with the same code only one can do that. */
function recordUse(io: Io, code: string): void {
  const failed = (error: unknown): never => {
    throw new CliError(`The use of this code could not be recorded (${errorCode(error)}). Nothing was sent.`, EXIT.apiFailure);
  };
  let folder: string;
  try {
    folder = privateFolder(io);
  } catch (error) {
    return failed(error);
  }
  removeOld(io, folder);
  try {
    writeFileSync(join(folder, USED + code), "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (errorCode(error) === "EEXIST") usedUp();
    failed(error);
  }
}

function secretFor(io: Io): string {
  try {
    return getSecret(privateFolder(io));
  } catch (error) {
    throw new CliError(`The confirmation codes could not be set up in ${join(configPath(io), "..")} (${errorCode(error)}). Nothing was sent.`, EXIT.apiFailure);
  }
}

/** Prints a code for the edit, and ends the command with nothing sent. */
async function askForCode(ctx: Ctx, apiKey: string, edit: Edit): Promise<never> {
  const { io } = ctx;
  const expiry = Math.floor((io.now() + LASTS_MS) / 1000);
  const code = codeFor(secretFor(io), apiKey, expiry, edit);
  await emit(ctx, {
    status: "needs_confirmation",
    business: edit.business,
    action: edit.action,
    changes: edit.changes.map(({ field, now, next }) => ({ field, now, will_be: next })),
    confirm: code,
    expires: new Date(expiry * 1000).toISOString(),
  });
  throw new CliError(
    `Nothing has been sent. Show this to the user and wait for their answer; if they say yes, run the same command again with --confirm ${code} within 10 minutes.`,
    EXIT.notRun,
  );
}

/**
 * Returns only if the edit that has just been shown is approved: by --confirm with a code for exactly
 * this edit, or by a person at the terminal. Anyone else is given a code. What it returns must be
 * called right before sending, and uses the code up.
 */
export async function confirmEdit(ctx: Ctx, apiKey: string, edit: Edit, interrupt: Interrupt): Promise<() => void> {
  const { io, opts } = ctx;
  const code = opts.confirm as string | undefined;
  if (code !== undefined) {
    const expiry = Number(code.split(".")[0]);
    if (codeFor(secretFor(io), apiKey, expiry, edit) !== code) {
      refuse(`This code does not match. It is for another change, account or computer, or what is on Google has changed since. ${NEW_CODE}`);
    }
    return () => recordUse(io, code);
  }
  if (!personPresent(io)) return askForCode(ctx, apiKey, edit);
  if (!(await confirm(ctx, interrupt))) refuse("Not approved.");
  if (interrupt.pressed) nothingSent();
  return () => {};
}
