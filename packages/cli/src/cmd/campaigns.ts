import {
  createLocalFalconCampaign,
  fetchLocalFalconCampaignReport,
  fetchLocalFalconCampaignReports,
  pauseLocalFalconCampaign,
} from "../../../../localfalcon.js";
import { callApi, outcomeUnknown, withReason } from "../api.js";
import type { Command, Ctx } from "../commands.js";
import { getApiKey } from "../config.js";
import { approve, campaignCost, emitSent, highestCampaignCost, maxCredits, sendApproved } from "../credits.js";
import { CliError, EXIT } from "../errors.js";
import { CAMPAIGN_SUMMARY_FIELDMASK } from "../fields.js";
import { emit, safeText } from "../output.js";
import { neededCommand } from "../shell.js";
import { printAndFail, withInterrupt, type Interrupt } from "../wait.js";
import { campaignOptions, describeStart, readCampaign } from "./campaignInput.js";
import { campaignApproval, campaignKey, CAMPAIGN_TIMEOUT_MS, CHECK_LIST, KEY_NOTE, LIMIT_NOTE, menu, runCommands } from "./campaignRuns.js";
import { dataOf, dateOption, getCommand, listCommand } from "./shared.js";

const CREATE = "The request to create this campaign";
const CREATE_NOTE =
  "Look for the campaign there by its name, and do not create it again until you have. If it was refused before it started, " +
  "only an unstarted draft is left, which never runs, uses no credits and does not appear in that list.";

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** The refusals that come before a campaign starts: too few credits, or something in it is missing. */
const NOT_STARTED = /\bnot have enough credits\b|\bmust finish configuring\b/i;

/**
 * The failure for a refused request to create a campaign. When the reply names the campaign, it
 * exists. Only a refusal known to come before the start leaves it as a draft; after any other it
 * may have started.
 */
function createFailure(error: unknown): { failure: unknown; draft?: string } {
  const { campaign_key: draft } = (error instanceof CliError ? error.detail ?? {} : {}) as { campaign_key?: string };
  if (!(error instanceof CliError) || !draft || error.exit === EXIT.outcomeUnknown) return { failure: error };
  if (!NOT_STARTED.test(error.message)) {
    return { failure: outcomeUnknown(CREATE, CHECK_LIST, { note: CREATE_NOTE, reason: `Local Falcon said: ${error.message}`, detail: error.detail }) };
  }
  return {
    draft,
    failure: new CliError(
      `${error.message}\nThe campaign was not started. An unstarted draft was left, with the key ${draft}. Nothing ran and no credits were used.\n` +
        "Finish the draft in the Local Falcon web app, or create the campaign again once the cause is fixed.",
      EXIT.partlyDone,
    ),
  };
}

const listOf = (value: unknown): any[] => (Array.isArray(value) ? value : []);

/** A line for each thing that was refused in a campaign that was created. `own` has the places with settings of their own. */
function leftOut(exceptions: any, own: object): string[] {
  // Adding is tried more than once, so one that is there already can be from an earlier try.
  const missing = (e: any) =>
    /already exists/i.test(e?.message) ? "may already be included"
    : /did not respond/i.test(e?.message) ? "may not have been added"
    : "was left out";
  const settings = (e: any) => (Object.hasOwn(own, e?.place_id) ? ", and its own settings may not have been applied" : "");
  return [
    ...listOf(exceptions?.locations).map((e) => `Location ${e?.place_id} ${missing(e)}${settings(e)}: ${e?.message}`),
    ...listOf(exceptions?.location_settings).map((e) => `The ${e?.setting} settings for ${e?.place_id} were not applied: ${e?.message}`),
    ...listOf(exceptions?.keywords).map((e) => `Keyword "${e?.keyword}" ${missing(e)}: ${e?.message}`),
  ];
}

async function createCampaign(ctx: Ctx, interrupt: Interrupt): Promise<void> {
  const { io } = ctx;
  const limit = maxCredits(ctx);
  const { params, cost: input, start, repeats, recipients } = await readCampaign(ctx);
  const { key: apiKey } = getApiKey(io);
  const { scans, ...cost } = campaignCost(input);
  const notes = [
    `That is ${count(scans, "scan")}, for ${count(input.placeIds.length, "location")} and ${count(input.keywords.length, "keyword")}.`,
    cost.note,
    repeats ? `It repeats ${repeats} until it is paused.` : "It runs once.",
    LIMIT_NOTE,
    describeStart(start, io.now(), "first").text,
    recipients.length > 0 && `When it runs, Local Falcon will email: ${safeText(recipients.join(", "))}.`,
  ];
  await approve(
    ctx,
    apiKey,
    {
      ...cost,
      note: notes.filter(Boolean).join("\n"),
      ifShort: "Local Falcon may recharge it, refuse to start the campaign, or pause it.",
    },
    "Each run of this campaign",
    interrupt,
  );

  // The only place a campaign is created. From here on, no failure may read as "nothing happened".
  let reply: any;
  try {
    reply = await sendApproved(io, interrupt, CREATE, CHECK_LIST, () => createLocalFalconCampaign(apiKey, params, { sendOnce: true }), {
      note: CREATE_NOTE,
      timeoutMs: CAMPAIGN_TIMEOUT_MS,
    });
  } catch (error) {
    const { failure, draft } = createFailure(error);
    if (draft) return printAndFail(ctx, { campaign_key: draft, status: "draft" }, failure as CliError);
    throw failure;
  }
  const key = dataOf(io, reply)?.campaign_key;
  if (typeof key !== "string" || !key) throw outcomeUnknown(CREATE, CHECK_LIST, { note: CREATE_NOTE, reason: "The reply did not name the campaign." });

  // The key goes to stderr first, because writing to stdout can fail after this command has ended.
  io.wentThrough(CREATE);
  io.err(`Campaign created. Campaign key: ${safeText(key)}. Do not create it again.\nSee its status and next run with: ${CHECK_LIST}\n`);

  const result = {
    campaign_key: key,
    name: params.name,
    frequency: params.frequency,
    start_date: start.date,
    start_time: start.time,
    scans_per_run: scans,
    credits_per_run: cost.credits,
    ...(cost.approximate && { approximate: true }),
  };
  const problems = leftOut(reply.exceptions, params.locationSettings ?? {});
  if (!problems.length) return emitSent(ctx, interrupt, CREATE, result);

  // A setting that was not applied leaves the campaign's own in its place, which can cost more.
  // A location that was refused can be in the campaign all the same, without any settings of its own.
  const unsure = [
    ...listOf(reply.exceptions.location_settings).map((e) => ({ placeId: String(e?.place_id), setting: String(e?.setting) })),
    ...listOf(reply.exceptions.locations)
      .filter((e) => Object.hasOwn(params.locationSettings ?? {}, e?.place_id))
      .map((e) => ({ placeId: String(e.place_id), setting: "all" })),
  ];
  if (unsure.length) {
    const highest = highestCampaignCost(input, unsure);
    Object.assign(result, { scans_per_run: highest.scans, credits_per_run: highest.credits, approximate: true });
    if (highest.credits > cost.credits) {
      const over = limit !== undefined && highest.credits > limit ? ` That is above --max-credits ${limit}.` : "";
      problems.push(
        `Each run can use up to about ${highest.credits} credits, not the ${cost.credits} that was shown.${over} ` +
          `To stop it from running: ${neededCommand("campaigns pause", "the campaign key", [key])}`,
      );
    }
  }
  return printAndFail(
    ctx,
    { ...result, exceptions: reply.exceptions },
    new CliError(
      `The campaign was created, but not everything asked for was accepted:\n${problems.join("\n")}\nDo not create it again. Change it in the Local Falcon web app.`,
      EXIT.partlyDone,
    ),
  );
}

export const campaignCommands: Command[] = [
  listCommand({
    path: ["campaigns", "list"],
    summary: "List your campaigns",
    examples: ["localfalcon campaigns list --all"],
    menu,
    columns: ["name", "report_key", "status", "last_run_date", "next_run_date"],
    text: ["name"],
    // The API gives false for a run there is none of.
    shown: (campaign) => ({ ...campaign, last_run_date: campaign.last_run_date || "", next_run_date: campaign.next_run_date || "" }),
    items: "reports",
    load: () => (key, size, token) =>
      fetchLocalFalconCampaignReports(key, String(size), undefined, undefined, undefined, undefined, token),
  }),
  getCommand({
    path: ["campaigns", "get"],
    summary: "Show one campaign's results",
    args: "<key>",
    note: KEY_NOTE,
    options: { run: { type: "string", help: "Date of an earlier run, as YYYY-MM-DD (the latest unless set)" } },
    examples: ["localfalcon campaigns get 1a2b3c4d5e6f7a8 --run 2026-01-31"],
    menu,
    fields: { summary: CAMPAIGN_SUMMARY_FIELDMASK },
    report: (ctx) => ctx.args[0],
    load(ctx) {
      const campaign = campaignKey(ctx);
      const run = dateOption(ctx, "run");
      return (key, fields) => fetchLocalFalconCampaignReport(key, campaign, run ?? "", fields);
    },
  }),
  {
    path: ["campaigns", "create"],
    summary: "Create a campaign, which scans locations and keywords on a schedule",
    options: { ...campaignOptions, ...campaignApproval },
    examples: [
      'localfalcon campaigns create --name "Weekly check" --place-id ChIJexample123abc456 --keyword "pizza,pizza near me" --grid 9 --radius 2 ' +
        '--frequency weekly --start-date 2030-03-01 --start-time "9:00 AM"',
      "localfalcon campaigns create --file campaign.json --max-credits 500",
    ],
    credits:
      "for each run, 1 for each grid point of every scan, and about 25 more for each scan with --ai-analysis. " +
      "A run has one scan for each location, keyword and platform. Later runs use credits without asking, until the campaign is paused",
    menu,
    run: (ctx) => withInterrupt((interrupt) => createCampaign(ctx, interrupt)),
  },
  ...runCommands,
  {
    path: ["campaigns", "pause"],
    summary: "Pause a campaign, so that it does not run until it is resumed",
    args: "<key>",
    note: KEY_NOTE,
    options: {},
    examples: ["localfalcon campaigns pause 1a2b3c4d5e6f7a8"],
    menu,
    async run(ctx) {
      const campaign = campaignKey(ctx);
      const { key } = getApiKey(ctx.io);
      const unknown = (reason: string) =>
        new CliError(withReason(`The campaign may or may not be paused. See its status with "${CHECK_LIST}". Pausing it again is safe and free.`, reason), EXIT.outcomeUnknown);
      try {
        await callApi(ctx.io, () => pauseLocalFalconCampaign(key, campaign), unknown);
      } catch (error) {
        // The API spells it both ways.
        const paused = error instanceof CliError && error.exit === EXIT.apiFailure && /\bis alr?eady paused\b/i.test(error.message);
        if (!paused) throw error;
        ctx.io.err("The campaign was already paused.\n");
      }
      await emit(ctx, { campaign_key: campaign, status: "paused" });
    },
  },
];
