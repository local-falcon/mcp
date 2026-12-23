import { resumeLocalFalconCampaign, runLocalFalconCampaign } from "../../../../localfalcon.js";
import { requireKey } from "../api.js";
import type { Command, Ctx, Io, Option } from "../commands.js";
import { getApiKey } from "../config.js";
import { approvalOptions, approve, emitSent, maxCredits, nothingSent, sendApproved, type Cost } from "../credits.js";
import { CliError, EXIT } from "../errors.js";
import { safeText } from "../output.js";
import { neededCommand } from "../shell.js";
import { parseDuration, printAndFail, timeoutOption, withInterrupt, type Interrupt } from "../wait.js";
import { describeStart, FURTHEST_ZONE_MS, readStart, startAsUtc, startOptions } from "./campaignInput.js";
import { findCampaign, inTime, lastRun, notListed, stillRunning, waitAndPrint, waitHint, type Found } from "./campaignWait.js";
import { monthFirst, oneArgument } from "./shared.js";

export const menu = "Campaigns";
export const CAMPAIGN_TIMEOUT_MS = 120_000;
/** The whole list, because a campaign can be past the first page. */
export const CHECK_LIST = "localfalcon campaigns list --all";
/** In the help of every command that takes one. */
export const KEY_NOTE = 'The key is the report_key of the campaign in "localfalcon campaigns list".';
export const LIMIT_NOTE = "--max-credits covers one run, checked now, not later runs.";

export const campaignApproval: Record<string, Option> = {
  ...approvalOptions,
  "max-credits": {
    type: "string",
    help:
      "Go ahead without asking, but only if the cost shown for one run is at most this many credits. " +
      "It is checked now, and limits neither later runs nor what auto recharge may add",
  },
};

export const campaignKey = (ctx: Ctx) => requireKey(oneArgument(ctx, "campaign key"), "campaign key");
const text = (value: unknown) => safeText(String(value));

/** The campaign to be sent a paid request. A failure here says that nothing was sent. */
async function findBeforeSending(io: Io, apiKey: string, key: string, interrupt: Interrupt, page?: string): Promise<Found> {
  try {
    const found = await interrupt.race(() => findCampaign(io, apiKey, key, page), nothingSent);
    if (!found) throw notListed(key);
    return found;
  } catch (error) {
    if (!(error instanceof CliError) || error.exit === EXIT.notRun) throw error;
    throw new CliError(`${error.message}\nNothing was sent.`, error.exit, error.detail);
  }
}

/**
 * What one run costs, when the list says so. `credits_per_run` must be the total for a run of the
 * whole campaign, with what AI Analysis adds. That part varies a little, and nothing here shows
 * whether it is included, so the figure is approximate.
 */
function listedCost({ credits_per_run: credits, scans, grid_size: grid }: any): Cost {
  const known = (typeof credits === "number" || (typeof credits === "string" && credits.trim() !== "")) && Number(credits) > 0;
  const short = "Local Falcon may recharge it, or pause the campaign and email you.";
  if (known) return { credits: Number(credits), approximate: true, ifShort: short };
  const size = [
    Number(scans) > 0 && `${Number(scans)} scan${Number(scans) === 1 ? "" : "s"} for each run`,
    Number(grid) > 0 && `a ${Number(grid)}x${Number(grid)} grid, unless a location has its own`,
  ].filter(Boolean);
  return { note: [size.length > 0 && `The campaign has ${size.join(", and ")}.`, `If your balance is too low for it: ${short}`].filter(Boolean).join("\n") };
}

/** How often a campaign repeats. Only "one time" means that it does not. */
function describeRepeat(frequency: unknown): string {
  if (frequency === "one time") return "It does not repeat.";
  if (typeof frequency === "string" && frequency.startsWith("every ")) return `It repeats ${text(frequency)} until it is paused.`;
  return "How often it repeats is not known. It may repeat until it is paused.";
}

const withNotes = (cost: Cost, ...notes: (string | false | undefined)[]): Cost => ({
  ...cost,
  note: [cost.note, ...notes].filter(Boolean).join("\n"),
});

async function runCampaign(ctx: Ctx, interrupt: Interrupt): Promise<void> {
  const { io, opts } = ctx;
  const key = campaignKey(ctx);
  const timeoutMs = parseDuration(opts.timeout as string);
  maxCredits(ctx);
  const { key: apiKey } = getApiKey(io);
  const alreadyRunning = (what: string) => new CliError(`${what} Nothing was sent. Wait for it with:\n${waitHint(key)}`, EXIT.notRun);
  const first = await findBeforeSending(io, apiKey, key, interrupt);
  if (first.campaign.status === "running") throw alreadyRunning("This campaign is already running.");
  const approved = listedCost(first.campaign);
  await approve(ctx, withNotes(approved, "This is one run now, as well as any that are scheduled.", LIMIT_NOTE), "This run", interrupt);

  // A scheduled run can start while the question waits for its answer, and a second run would be paid for as well.
  const found = await findBeforeSending(io, apiKey, key, interrupt, first.page);
  const { campaign } = found;
  if (campaign.status === "running" || lastRun(campaign) !== lastRun(first.campaign)) {
    throw alreadyRunning("A run of this campaign has started in the meantime.");
  }
  const cost = listedCost(campaign);
  // Without a cost, the number of scans and the grid are what was shown in its place.
  const resized = ["scans", "grid_size"].some((field) => String(campaign[field]) !== String(first.campaign[field]));
  if (approved.credits === undefined ? resized : !(cost.credits !== undefined && cost.credits <= approved.credits)) {
    throw new CliError("The cost or size of a run is no longer what was shown. Nothing was sent. See what it is now with the same command.", EXIT.notRun);
  }

  // The only place a run is sent. From here on, no failure may read as "nothing happened".
  const what = "The campaign run";
  const before = lastRun(campaign) ? ` from ${text(campaign.last_run)}` : "";
  const note = `It went through if the campaign's status is running, or its last_run has changed${before}.`;
  let sent = false;
  const send = () => {
    sent = true;
    return runLocalFalconCampaign(apiKey, key);
  };
  try {
    await sendApproved(io, interrupt, what, CHECK_LIST, send, { note, timeoutMs: CAMPAIGN_TIMEOUT_MS });
  } catch (error) {
    if (!sent || !(error instanceof CliError) || error.exit !== EXIT.notRun) throw error;
    throw new CliError(
      `${error.message}\nLocal Falcon pauses a campaign that it cannot charge for. Once you have enough credits: ${neededCommand("campaigns resume", "the campaign key", [key])}`,
      EXIT.notRun,
    );
  }

  // The key goes to stderr first, because writing to stdout can fail after this command has ended.
  io.wentThrough(what);
  io.err(`Campaign run accepted. Campaign key: ${key}. Do not run it again.\n`);
  if (interrupt.pressed) return printAndFail(ctx, { campaign_key: key, status: "running" }, stillRunning(key, true));
  if (opts.wait) return waitAndPrint(ctx, apiKey, key, { found, seenRunning: false, timeoutMs, interrupt });
  io.err(`Wait for it with: ${waitHint(key)}\n`);
  await emitSent(ctx, interrupt, what, { campaign_key: key, name: campaign.name, status: "running", credits: cost.credits, approximate: cost.approximate });
}

async function waitCampaign(ctx: Ctx, interrupt: Interrupt): Promise<void> {
  const { io, opts } = ctx;
  const key = campaignKey(ctx);
  const timeoutMs = parseDuration(opts.timeout as string);
  const { key: apiKey } = getApiKey(io);
  const started = io.now();
  const found = await interrupt.race(
    () => inTime(io, timeoutMs, () => findCampaign(io, apiKey, key)),
    () => { throw new CliError("Cancelled.", EXIT.stillProcessing); },
  );
  if (!found) throw notListed(key);
  const seenRunning = found.campaign.status === "running";
  const left = Math.max(0, timeoutMs - (io.now() - started));
  await waitAndPrint(ctx, apiKey, key, { found, seenRunning, ended: !seenRunning, timeoutMs: left, interrupt });
}

async function resumeCampaign(ctx: Ctx, interrupt: Interrupt): Promise<void> {
  const { io } = ctx;
  const key = campaignKey(ctx);
  const start = readStart(ctx);
  maxCredits(ctx);
  const { key: apiKey } = getApiKey(io);
  const { campaign, page } = await findBeforeSending(io, apiKey, key, interrupt);
  if (campaign.status === "running" || campaign.status === "scheduled") {
    throw new CliError(`This campaign is not paused: its status is ${campaign.status}. Nothing was sent.`, EXIT.notRun);
  }
  const when = start && describeStart(start, io.now(), "next");
  await approve(
    ctx,
    withNotes(
      listedCost(campaign),
      describeRepeat(campaign.frequency),
      LIMIT_NOTE,
      when?.text,
      !when && "The next run follows the campaign's own schedule, which is not shown while it is paused, so a run may follow soon.",
      when && !when.soon && "Local Falcon may keep the campaign's own schedule instead, so a run may follow sooner.",
    ),
    "Each run of this campaign",
    interrupt,
  );

  // The only place a campaign is resumed.
  const what = "The request to resume this campaign";
  const note = "It went through if the campaign's status is scheduled or running.";
  await sendApproved(
    io,
    interrupt,
    what,
    CHECK_LIST,
    () => resumeLocalFalconCampaign(apiKey, key, monthFirst(start?.date), start?.time, { sendOnce: true }),
    { note, timeoutMs: CAMPAIGN_TIMEOUT_MS },
  );
  io.wentThrough(what);
  io.err(`Campaign resumed. Campaign key: ${key}. Do not resume it again.\n`);

  // Only the list says when the next run is. Not being able to read it changes nothing.
  const now = await interrupt.race(
    () => findCampaign(io, apiKey, key, page).then((found) => found?.campaign, () => undefined),
    () => undefined,
  );
  const next = Number(now?.next_run) > 0 ? { next_run: now.next_run, next_run_date: now.next_run_date } : undefined;
  if (next) {
    const moved = start && Math.abs(Number(next.next_run) * 1000 - startAsUtc(start)) > FURTHEST_ZONE_MS;
    io.err(`Next run: ${text(next.next_run_date)}.${moved ? " That is the campaign's own schedule, not the date you gave." : ""}\n`);
  }
  await emitSent(ctx, interrupt, what, { campaign_key: key, name: campaign.name, status: now?.status ?? "scheduled", ...next });
}

const waitTimeout = { ...timeoutOption, default: "60m" };

export const runCommands: Command[] = [
  {
    path: ["campaigns", "run"],
    summary: "Run a campaign now",
    args: "<key>",
    note: KEY_NOTE,
    options: {
      ...campaignApproval,
      wait: { type: "boolean", help: "Wait for the run to finish and print its scan reports" },
      timeout: { ...waitTimeout, help: "With --wait: how long to wait, such as 90s, 15m or 2h" },
    },
    examples: ["localfalcon campaigns run 1a2b3c4d5e6f7a8", "localfalcon campaigns run 1a2b3c4d5e6f7a8 --yes --wait --timeout 2h"],
    credits:
      "1 for each grid point of every scan, and about 25 more for each scan with AI Analysis. " +
      "When Local Falcon does not give the total for a campaign, the command says so, and --max-credits sends nothing",
    menu,
    run: (ctx) => withInterrupt((interrupt) => runCampaign(ctx, interrupt)),
  },
  {
    path: ["campaigns", "wait"],
    summary: "Wait for a running campaign and print its scan reports",
    args: "<key>",
    note: `${KEY_NOTE} For a campaign that is not running, it looks again after 15 seconds and then prints the reports of its last run.`,
    options: { timeout: waitTimeout },
    examples: ["localfalcon campaigns wait 1a2b3c4d5e6f7a8 --timeout 2h"],
    menu,
    run: (ctx) => withInterrupt((interrupt) => waitCampaign(ctx, interrupt)),
  },
  {
    path: ["campaigns", "resume"],
    summary: "Switch a paused campaign's schedule back on",
    args: "<key>",
    note: KEY_NOTE,
    options: {
      "start-date": { ...startOptions["start-date"], help: "Date of the next run, as YYYY-MM-DD; the campaign's own schedule unless set" },
      "start-time": { ...startOptions["start-time"], help: 'With --start-date: time of the next run in your account\'s time zone, such as "9:00 AM"' },
      ...campaignApproval,
    },
    examples: [
      "localfalcon campaigns resume 1a2b3c4d5e6f7a8",
      'localfalcon campaigns resume 1a2b3c4d5e6f7a8 --start-date 2030-03-01 --start-time "9:00 AM"',
    ],
    credits: "none to resume, but every run after it uses credits",
    menu,
    run: (ctx) => withInterrupt((interrupt) => resumeCampaign(ctx, interrupt)),
  },
];
