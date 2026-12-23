import { callSpending, outcomeUnknown, type SpendingOptions } from "./api.js";
import { getAccount } from "./cmd/account.js";
import type { Ctx, Io, Option } from "./commands.js";
import { getApiKey } from "./config.js";
import { CliError, EXIT, wentThrough } from "./errors.js";
import { emit, type ListView } from "./output.js";
import { personPresent } from "./person.js";
import type { Interrupt } from "./wait.js";

/**
 * What a request will use. No number means that it is not known; `atMost` that it can be less.
 * `ifShort` says what happens when the balance is below it.
 */
export type Cost = { credits?: number; approximate?: boolean; atMost?: boolean; note?: string; ifShort?: string };

const AI_ANALYSIS_CREDITS = 25;

/** One credit for each grid point. What AI Analysis adds varies a little. */
export function scanCost(grid: number, ai: boolean): Cost {
  const points = grid * grid;
  return ai ? { credits: points + AI_ANALYSIS_CREDITS, approximate: true } : { credits: points };
}

export const MAP_PLATFORMS = ["native", "google", "apple"];
export const AI_PLATFORMS = ["gaio", "aimode", "chatgpt", "gemini"];

export type KeywordType = "traditional" | "ai" | "both";

export type CampaignInput = {
  placeIds: string[];
  keywords: string[];
  grid: number;
  /** Each location's own map unless given. */
  platforms?: string[];
  keywordType?: KeywordType;
  ai?: boolean;
  /** What a location has in place of the campaign's own settings, by place ID. */
  locations?: Record<string, { grid?: number; platforms?: string[] }>;
};

/**
 * How many times one keyword is scanned at a location. "native" is the location's own map, Google or
 * Apple, and a platform is scanned once however often it is named. Which map a location has is not
 * known here, so next to only one of the two "native" counts as the other: `uncertain`.
 */
export function platformScans(platforms: string[] = ["native"], keywordType: KeywordType = "both"): { count: number; uncertain: boolean } {
  const maps = new Set(keywordType === "ai" ? [] : platforms.filter((p) => MAP_PLATFORMS.includes(p)));
  const ai = new Set(keywordType === "traditional" ? [] : platforms.filter((p) => AI_PLATFORMS.includes(p)));
  const named = maps.size - (maps.has("native") ? 1 : 0);
  const mapScans = Math.min(maps.size, 2);
  return { count: mapScans + ai.size, uncertain: maps.has("native") && named === 1 };
}

/** What one run of a campaign uses: a scan for every location, keyword and platform. */
export function campaignCost(input: CampaignInput): Cost & { scans: number } {
  let scans = 0;
  let credits = 0;
  let uncertain = false;
  for (const placeId of input.placeIds) {
    const own = input.locations?.[placeId];
    const platforms = platformScans(own?.platforms ?? input.platforms, input.keywordType);
    const here = platforms.count * input.keywords.length;
    scans += here;
    credits += here * (scanCost(own?.grid ?? input.grid, input.ai === true).credits ?? 0);
    uncertain ||= platforms.uncertain;
  }
  return {
    scans,
    credits,
    ...((uncertain || input.ai) && { approximate: true }),
    ...(uncertain && { note: "A location is scanned once where its own map is also named, so this can be less." }),
  };
}

/**
 * The most a run can use when some of the locations' own settings may not have been applied. Each
 * location is taken at the higher of its own setting and the campaign's. A `setting` other than
 * "grid" or "platforms" means both.
 */
export function highestCampaignCost(input: CampaignInput, unsure: { placeId: string; setting: string }[]): Cost & { scans: number } {
  const locations = { ...input.locations };
  for (const { placeId, setting } of unsure) {
    const own = { ...locations[placeId] };
    if (setting !== "platforms") own.grid = Math.max(own.grid ?? input.grid, input.grid);
    const scans = (platforms?: string[]) => platformScans(platforms, input.keywordType).count;
    if (setting !== "grid" && scans(input.platforms) > scans(own.platforms ?? input.platforms)) own.platforms = input.platforms ?? ["native"];
    locations[placeId] = own;
  }
  return { ...campaignCost({ ...input, locations }), approximate: true };
}

/** The options of every command that asks for approval. */
export const approvalOptions: Record<string, Option> = {
  "max-credits": {
    type: "string",
    help: "Go ahead without asking, but only if the cost shown is at most this many credits. Limits the credits used, not what auto recharge may add",
  },
  yes: { type: "boolean", help: "Go ahead without asking; --max-credits still applies" },
};

export function maxCredits({ opts }: Ctx): number | undefined {
  const value = opts["max-credits"];
  if (value === undefined) return;
  if (!/^\d+$/.test(String(value))) throw new CliError("--max-credits must be a whole number of 0 or more.", EXIT.usage);
  return Number(value);
}

export const nothingSent = (): never => {
  throw new CliError("Cancelled. Nothing was sent.", EXIT.notRun);
};

const inCredits = (n: number) => `${n.toLocaleString("en-US")} credit${n === 1 ? "" : "s"}`;

/** Asks in the terminal. Ctrl-C and the end of the input are both a no. A key pressed before the cost was shown is no answer to it. */
export async function confirm({ io }: Ctx, interrupt: Interrupt): Promise<boolean> {
  const answer = await interrupt.race(
    () => io.ask("Continue? [y/N] ", false, true).catch((error) => {
      if (error instanceof CliError && error.exit === EXIT.notRun) return nothingSent();
      throw error;
    }),
    nothingSent,
  );
  return /^(y|yes)$/i.test(answer.trim());
}

/**
 * Shows what a request will use, and returns only if it may be sent. `what` starts a
 * sentence, as in "This scan". The caller keeps `interrupt` until the request is sent.
 */
export async function approve(ctx: Ctx, cost: Cost, what: string, interrupt: Interrupt): Promise<void> {
  const { io, opts } = ctx;
  const limit = maxCredits(ctx);
  const { key } = getApiKey(io);
  const balance = await interrupt.race(
    () => getAccount(io, key).then(
      (account): number | undefined => account.credits,
      (error) => {
        if (error instanceof CliError && error.exit === EXIT.signIn) throw error;
        return undefined;
      },
    ),
    nothingSent,
  );

  const { credits } = cost;
  const qualifier = cost.atMost ? "up to " : cost.approximate ? "about " : "";
  const lines = [
    credits === undefined ? `${what} will use credits, but how many is not known.` : `${what} will use ${qualifier}${inCredits(credits)}.`,
    ...(cost.note ? [cost.note] : []),
    balance === undefined ? "Your balance could not be read." : `Your balance is ${inCredits(balance)}.`,
    "If auto recharge is on in your account, it may add credits.",
  ];
  if (credits !== undefined && balance !== undefined && balance < credits) {
    lines.push(["Warning: your balance is below this cost.", cost.ifShort].filter(Boolean).join(" "));
  }
  io.err(`${lines.join("\n")}\n`);

  const refuse = (reason: string): never => {
    throw new CliError(`${reason} Nothing was sent.`, EXIT.notRun);
  };
  if (limit !== undefined) {
    if (credits === undefined) {
      throw new CliError(
        "The cost is not known, so it cannot be held to --max-credits. Nothing was sent. " +
          "Work it out from the scans and the grid shown above, ask the user, and if they agree use --yes in place of --max-credits.",
        EXIT.notRun,
      );
    }
    if (credits > limit) return refuse(`The cost is above --max-credits ${limit}.`);
    return;
  }
  if (opts.yes) return;
  if (!personPresent(io)) {
    return refuse("This uses credits, so it needs approval: add --yes, or --max-credits <n> to set a limit.");
  }
  if (!(await confirm(ctx, interrupt))) return refuse("Not approved.");
  io.err("\n");
}

const LATE_REPLY_MS = 1_500;

/** After Ctrl-C the reply can be a moment away. It has the key of what was started, or says why nothing was. */
export function lateReply<T>(io: Io, sending: Promise<T>, unknown: () => CliError): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = io.after(LATE_REPLY_MS, () => reject(unknown()));
    sending.then(resolve, reject).finally(cancel);
  });
}

/** Sends an approved request, unless Ctrl-C has been pressed. After it, no failure may read as "nothing happened". */
export function sendApproved<T>(
  io: Io,
  interrupt: Interrupt,
  what: string,
  checkCommand: string,
  fn: () => Promise<T>,
  options: SpendingOptions,
): Promise<T> {
  if (interrupt.pressed) nothingSent();
  const sending = callSpending(io, what, checkCommand, fn, options);
  return interrupt.race(
    () => sending,
    () => lateReply(io, sending, () => outcomeUnknown(what, checkCommand, { note: options.note })),
  );
}

/** Writes the result of a request that has gone through. Failing to write it must not look like a reason to send it again. */
export async function emitSent(
  ctx: Ctx,
  interrupt: Interrupt,
  what: string,
  ...result: [data: unknown, list?: ListView]
): Promise<void> {
  const fail = (reason: string): never => {
    throw new CliError(`${reason}\n${wentThrough(what)}`, EXIT.partlyDone);
  };
  await interrupt.race(
    () => emit(ctx, ...result).catch((error) => fail((error as Error).message)),
    () => fail("Cancelled before the result was written."),
  );
}
