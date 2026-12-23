import pkg from "../package.json" with { type: "json" };
import { within } from "./api.js";
import { getAccount } from "./cmd/account.js";
import type { Command, Io } from "./commands.js";
import { getApiKey, hasEnvironmentKey, KEY_VARIABLE } from "./config.js";
import { CliError, EXIT } from "./errors.js";
import { answerLines, argvFor, type Answers } from "./inputs.js";
import { confirm, loading, oneLine, pause, select, type Item } from "./prompts.js";
import { askAll, type Screen } from "./questions.js";
import { Quit, styleOf, type Style } from "./screen.js";
import { commandLine } from "./shell.js";

type Run = (argv: string[], io: Io) => Promise<number>;

const ACCOUNT_MS = 3_000;
const LOGIN = "auth login";
const LOGOUT = "auth logout";
const nameOf = (command: Command) => command.path.join(" ");

/** The headings in order, each with a hint. A command brings its own heading, and one that is not here goes last. */
const HEADINGS: Record<string, string> = {
  Scans: "run one, or estimate the cost",
  Campaigns: "create, run, pause, resume",
  Reports: "scans, trends, competitors, keywords",
  "Reviews and profile": "read and change a Google Business Profile",
  Locations: "saved, search, add",
  "Falcon Guard": "see alerts and changes",
  "Help articles": "search how things work",
  Account: "plan, credits, sign in or out",
};
export const menuOrder = Object.keys(HEADINGS);

export function topMenu(table: Command[]): Item<string>[] {
  const used = new Set(table.map((command) => command.menu));
  return [...menuOrder.filter((menu) => used.has(menu)), ...[...used].filter((menu) => !menuOrder.includes(menu))].map((menu) => ({
    label: menu,
    hint: HEADINGS[menu],
    value: menu,
  }));
}

/** Without `signedIn` it is not known: the account could not be read in time. */
type Account = { signedIn?: boolean; email?: string; credits?: number; problem?: string };

async function readAccount(io: Io, header: string[]): Promise<Account> {
  try {
    const { key } = getApiKey(io);
    const { email, credits } = await loading(io, "Loading your account", () => within(io, ACCOUNT_MS, () => getAccount(io, key)), header);
    return { signedIn: true, email, credits };
  } catch (error) {
    if (error instanceof Quit) throw error;
    const refused = error instanceof CliError && error.exit === EXIT.signIn;
    if (!refused) return {};
    if (!hasEnvironmentKey(io)) return { signedIn: false };
    return { signedIn: false, problem: `The key in ${KEY_VARIABLE} does not work, and is used instead of signing in. Unset it first.` };
  }
}

function headerOf(style: Style, account?: Account): string[] {
  const { signedIn, email, credits, problem } = account ?? {};
  const known = [email ? `Signed in as ${oneLine(email)}` : "Signed in", credits !== undefined && `${credits.toLocaleString("en-US")} credits`];
  const status = signedIn ? known.filter(Boolean).join(`  ${style.dot}  `) : signedIn === false ? "Not signed in" : undefined;
  return [
    `   ${style.bold(style.red("LOCAL FALCON"))}${" ".repeat(29)}${style.blue(`v${pkg.version}`)}`,
    ...[status, problem].filter(Boolean).map((line) => `   ${line}`),
    "",
  ];
}

/** An Io for one command. What the command left unfinished cannot write, or go on checking, once it is over. */
function commandIo(io: Io, over: Partial<Io> = {}): { io: Io; end(): void } {
  let ended = false;
  // The width is read when it is needed, so the property is copied and not its value.
  const own: Io = Object.defineProperties({} as Io, Object.getOwnPropertyDescriptors(io));
  Object.assign(own, over);
  const { out, err, sleep } = own;
  own.out = (s) => { if (!ended) out(s); };
  own.err = (s) => { if (!ended) err(s); };
  own.sleep = async (ms) => {
    await sleep(ms);
    if (ended) await new Promise(() => {});
  };
  return { io: own, end: () => { ended = true; } };
}

/** Reads lists for the questions with the commands that print them. What has been read is kept until `forget`. */
function listReader(io: Io, run: Run) {
  const kept = new Map<string, any[]>();
  return {
    forget: () => kept.clear(),
    async read(argv: string[]): Promise<any[]> {
      const name = argv.join(" ");
      const found = kept.get(name);
      if (found) return found;
      let [stdout, stderr] = ["", ""];
      const own = commandIo(io, { stdoutTty: false, stderrTty: false, out: (s) => { stdout += s; }, err: (s) => { stderr += s; } });
      const code = await run(argv, own.io);
      own.end();
      if (code !== EXIT.ok) throw new CliError(stderr.trim(), code);
      const rows = JSON.parse(stdout);
      kept.set(name, rows);
      return rows;
    },
  };
}

/** The command that was run, for whoever wants to type it next time. */
export function sameThing(style: Style, command: Command, argv: string[], platform: NodeJS.Platform = process.platform): string {
  const line = commandLine(argv, platform);
  if (line) return `${style.blue(`Same thing as a command${platform === "win32" ? ", for PowerShell" : ""}:`)}\n${line}`;
  return `An answer has characters that cannot be pasted safely here, so the command is not shown. To use it, type it yourself.\nIts options: localfalcon ${nameOf(command)} --help`;
}

/** Runs a command as if it had been typed, and shows how to type it. */
async function runAndShow(io: Io, run: Run, command: Command, answers: Answers): Promise<number> {
  const style = styleOf(io);
  const argv = argvFor(command, answers);
  io.err(`${[`   ${style.bold(oneLine(command.summary))}`, ...answerLines(command, answers), "", ""].join("\n")}`);
  const own = commandIo(io);
  // The command may ask a question of its own, and Ctrl-C must reach it.
  await io.keys?.release();
  const code = await run(argv, own.io);
  own.end();
  io.err(`\n${sameThing(style, command, argv)}\n\n`);
  await pause(io);
  return code;
}

/**
 * The screen a person sees when they type the name of the tool alone. It asks what to do, builds the
 * command line for it and runs that, so checks, costs, approval and failures are the commands' own.
 */
export async function guided(io: Io, table: Command[], run: Run): Promise<number> {
  try {
    for (;;) await session(io, table, run);
  } catch (error) {
    if (error instanceof Quit) return error.exit;
    throw error;
  } finally {
    await io.keys?.release();
  }
}

/** Runs until the person signs in or out, or their key is refused. */
async function session(io: Io, table: Command[], run: Run): Promise<void> {
  const style = styleOf(io);
  const account = await readAccount(io, headerOf(style));
  const lists = listReader(io, run);
  const question = "What would you like to do?";

  if (account.signedIn === false) {
    // The help articles need a key too.
    const login = await select(io, question, [{ label: "Sign in", value: true }, { label: "Quit", value: false }], { context: headerOf(style, account) });
    if (!login) throw new Quit(0);
    await runAndShow(io, run, table.find((c) => nameOf(c) === LOGIN)!, {});
    return;
  }

  let menu: string | undefined;
  for (;;) {
    menu = await select(io, question, topMenu(table), { context: headerOf(style, account), initial: (value) => value === menu });
    if (menu === undefined) throw new Quit(0);
    const listed = table.filter((c) => c.menu === menu && nameOf(c) !== LOGIN);
    let command: Command | undefined;
    for (;;) {
      const items = listed.map((c) => ({ label: c.summary, hint: c.credits && "uses credits", value: c }));
      command = await select(io, menu, items, { context: headerOf(style, account), initial: (value) => value === command });
      if (!command) break;
      if (await perform({ io, header: headerOf(style, account), read: lists.read }, run, command)) return;
      lists.forget();
      // What a paid command has used is not in the balance that was read.
      if (command.credits) account.credits = undefined;
    }
  }
}

/** Asks for what a command needs and runs it. True means that who is signed in may have changed. */
async function perform(screen: Screen, run: Run, command: Command): Promise<boolean> {
  const { io, header } = screen;
  if (nameOf(command) === LOGOUT && !(await confirm(io, "Sign out and delete the stored API key?", { context: header }))) return false;
  const answers: Answers = {};
  let code: number = EXIT.ok;
  // Answers that were refused, or a cost that was declined, can be changed and tried again.
  const again = () => code === EXIT.usage || code === EXIT.notRun;
  do {
    try {
      if (!(await askAll(screen, command, answers, again()))) return false;
    } catch (error) {
      if (error instanceof CliError && error.exit === EXIT.signIn) return true;
      throw error;
    }
    code = await runAndShow(io, run, command, answers);
    // With no answers there is nothing to change.
  } while (again() && Object.keys(answers).length);
  return code === EXIT.signIn || nameOf(command) === LOGOUT;
}
