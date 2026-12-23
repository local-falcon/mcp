import { browserLogin, openBrowser } from "../browserLogin.js";
import type { Command, Ctx, Io } from "../commands.js";
import { configPath, deleteApiKey, getApiKey, hasEnvironmentKey, KEY_VARIABLE, parseKey, saveApiKey } from "../config.js";
import { CliError, EXIT } from "../errors.js";
import { emit, safeText } from "../output.js";
import { personPresent } from "../person.js";
import { unlessInterrupted } from "../wait.js";
import { getAccount } from "./account.js";

async function readKey({ io }: Ctx): Promise<string> {
  const key = parseKey(io.stdinTty ? await io.ask("Paste your API key (it will not be shown): ", true) : await io.readStdin());
  if (!key) throw new CliError("That is not a valid API key. It must be one line of text without spaces.", EXIT.usage);
  return key;
}

/** Says what the environment variable, which wins over the stored key, does to later commands. */
function noteEnvironmentKey(io: Io, whenValid: string): void {
  if (!hasEnvironmentKey(io)) return;
  const valid = parseKey(io.env[KEY_VARIABLE]!) !== undefined;
  io.err(`${KEY_VARIABLE} ${valid ? whenValid : "is set, but it is not a valid API key. Unset it, or other commands will fail."}\n`);
}

/** Signs in and stores the key, once the account call has shown that it works. */
export async function login(ctx: Ctx, signIn = () => browserLogin(ctx.io, openBrowser)): Promise<void> {
  const { io, opts } = ctx;
  if (!opts.key && !personPresent(io)) {
    throw new CliError(
      "Signing in with a browser needs an interactive terminal. " +
        `Send an API key on stdin to "localfalcon auth login --key", or set ${KEY_VARIABLE}.`,
      EXIT.signIn,
    );
  }
  const key = opts.key ? await readKey(ctx) : await signIn();
  const account = await unlessInterrupted(
    () => getAccount(io, key),
    () => { throw new CliError("Cancelled. Nothing was saved.", EXIT.notRun); },
  );
  saveApiKey(io, key);

  io.err(
    `Signed in${account.email ? ` as ${safeText(account.email)}` : ""}.\n` +
      `Your API key is stored in ${configPath(io)}. Programs that run as you, including AI agents, can use it.\n`,
  );
  noteEnvironmentKey(io, "is also set, and is used instead of the stored key.");
}

export const authCommands: Command[] = [
  {
    path: ["auth", "login"],
    summary: "Sign in with your browser or an API key",
    options: { key: { type: "boolean", help: "Enter an API key when asked, or send it on stdin" } },
    examples: ["localfalcon auth login", "localfalcon auth login --key", "localfalcon auth login --key < key.txt"],
    menu: "Account",
    run: (ctx) => login(ctx),
  },
  {
    path: ["auth", "status"],
    summary: "Show whether you are signed in, and as whom",
    options: {},
    examples: ["localfalcon auth status"],
    menu: "Account",
    async run(ctx) {
      const { key, from } = getApiKey(ctx.io);
      const account = await getAccount(ctx.io, key);
      const row = { source: from, email: account.email ?? null, plan: account.package ?? null, credits: account.credits };
      await emit(ctx, row, { rows: [row], columns: Object.keys(row) });
    },
  },
  {
    path: ["auth", "logout"],
    summary: "Delete the stored API key from this computer",
    options: {},
    examples: ["localfalcon auth logout"],
    menu: "Account",
    async run({ io }) {
      // Nothing is revoked: other connected apps use the same key and would be signed out too.
      const deleted = deleteApiKey(io);
      io.err(
        `${deleted ? `Signed out. Deleted ${configPath(io)}.` : "No key was stored on this computer."}\n` +
          "Other apps connected to your Local Falcon account stay connected.\n",
      );
      noteEnvironmentKey(io, "is still set, so commands will keep using that key.");
    },
  },
];
