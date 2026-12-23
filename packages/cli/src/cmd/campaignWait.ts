import { fetchLocalFalconCampaignReports, fetchLocalFalconReports } from "../../../../localfalcon.js";
import { callApi, within } from "../api.js";
import type { Ctx, Io } from "../commands.js";
import { emitSent } from "../credits.js";
import { CliError, EXIT } from "../errors.js";
import { REPORT_SUMMARY_FIELDMASK } from "../fields.js";
import { emit, safeText } from "../output.js";
import { neededCommand, suggestion } from "../shell.js";
import { pollUntil, printAndFail, progressLine, type Interrupt } from "../wait.js";
import { dataOf, monthFirst, pageOf, pick } from "./shared.js";

const PAGE_SIZE = "100";
const READ_MS = 60_000;
const BETWEEN_MS = 15_000;
const SCAN_FIELDS = REPORT_SUMMARY_FIELDMASK.split(",");

/** Runs a read that must not hang: something is still to be sent after it, or a result to be printed. */
export async function inTime<T>(io: Io, ms: number, work: () => Promise<T>): Promise<T> {
  try {
    return await within(io, ms, work);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("The request to Local Falcon timed out.", EXIT.apiFailure);
  }
}

/** A campaign as the list shows it, and the page it is on. The list is newest first, so it stays on that page. */
export type Found = { campaign: any; page?: string };

/**
 * Looks a campaign up in the list, from `page` on. Only the list has the status, and it cannot be
 * asked for one campaign.
 */
export async function findCampaign(io: Io, apiKey: string, key: string, page?: string): Promise<Found | undefined> {
  const seen = new Set<string>();
  for (;;) {
    const current = page;
    const reply = await inTime(io, READ_MS, () => callApi(io, () =>
      fetchLocalFalconCampaignReports(apiKey, PAGE_SIZE, undefined, undefined, undefined, undefined, current),
    ));
    const { items, next } = pageOf(dataOf(io, reply), "reports");
    const campaign = items.find((item) => item?.report_key === key);
    if (campaign) return { campaign, page };
    if (!next) return undefined;
    if (seen.has(next)) throw new CliError("Local Falcon repeated a page of your campaigns, so this one could not be looked up.", EXIT.apiFailure);
    seen.add(next);
    page = next;
  }
}

export const notListed = (key: string) =>
  new CliError(`No campaign with the key ${key} is in your list of campaigns. An unstarted draft is not listed.`, EXIT.apiFailure);

export const waitHint = (key: string) => neededCommand("campaigns wait", "the campaign key", [key]);

export const stillRunning = (key: string, seen: boolean) =>
  new CliError(
    `The campaign ${seen ? "is" : "may be"} still running. Do not run it again. Checking again costs nothing:\n${waitHint(key)}`,
    EXIT.stillProcessing,
  );

/** When a campaign last ran. The API gives false, or nothing, for one that has not. */
export const lastRun = (campaign: any) => (Number(campaign.last_run) > 0 ? String(campaign.last_run) : undefined);

const summaryOf = (key: string, campaign: any) => ({
  campaign_key: key,
  name: campaign.name,
  status: campaign.status,
  last_run: campaign.last_run,
  last_run_date: campaign.last_run_date,
});

type WaitOptions = {
  found: Found;
  /** Whether this run has been seen in progress. If not, a reading only counts once last_run has moved. */
  seenRunning: boolean;
  /** Whether `found` already counts as a reading of a run that is over, as when nothing was sent before it. */
  ended?: boolean;
  timeoutMs: number;
  interrupt: Interrupt;
};

/**
 * Waits for a run to end: two readings in a row that are not "running", because the status can drop
 * out for a moment while the scans are being set up. Gives no campaign at the time limit or at Ctrl-C.
 */
async function waitForRun(io: Io, apiKey: string, key: string, o: WaitOptions): Promise<{ campaign?: any; seen: boolean; failure?: CliError }> {
  const before = lastRun(o.found.campaign);
  let page = o.found.page;
  let seen = o.seenRunning;
  let ended = o.ended ? 1 : 0;
  const what = `Waiting for campaign ${key}`;
  const progress = progressLine(io, what);

  const check = async () => {
    const found = await findCampaign(progress.io, apiKey, key, page);
    page = found?.page;
    if (!found) return undefined;
    if (found.campaign.status === "running") {
      seen = true;
      ended = 0;
      return undefined;
    }
    if (!seen && !o.ended && lastRun(found.campaign) === before) return undefined;
    return ++ended >= 2 ? found.campaign : undefined;
  };

  if (!progress.live) io.err(`${what}.\n`);
  try {
    const campaign = await o.interrupt.race<any>(
      async () => {
        // The first check comes at once, which would be no second look at what has just been read.
        const pause = o.ended ? Math.min(BETWEEN_MS, o.timeoutMs) : 0;
        if (pause) await io.sleep(pause);
        return pollUntil(io, { check, timeoutMs: o.timeoutMs - pause, intervalMs: BETWEEN_MS, maxIntervalMs: 60_000, soon: () => ended > 0 });
      },
      () => undefined,
    );
    return { campaign, seen };
  } catch (error) {
    if (error instanceof CliError) return { seen, failure: error };
    throw error;
  } finally {
    progress.stop();
  }
}

/**
 * The scan reports of a campaign's last run, with their summary fields. Every scan carries the time of its run, which separates
 * them from the scans of other runs. `problem` says why some or all are missing.
 */
async function readRunReports(io: Io, apiKey: string, key: string, run: string | undefined, interrupt: Interrupt): Promise<{ reports: any[]; problem?: string }> {
  if (!run) return { reports: [], problem: "Local Falcon did not say when it ran." };
  // The API reads the date in the account's time zone, so it is asked from the day before.
  const since = monthFirst(new Date((Number(run) - 86_400) * 1000).toISOString().slice(0, 10));
  const reports: any[] = [];
  const seen = new Set<string>();
  let token: string | undefined;
  try {
    do {
      const current = token;
      const reply = await interrupt.race(
        () => inTime(io, READ_MS, () => callApi(io, () =>
          fetchLocalFalconReports(apiKey, PAGE_SIZE, current, since, undefined, undefined, undefined, undefined, key),
        )),
        () => { throw new CliError("Cancelled.", EXIT.partlyDone); },
      );
      const { items, next } = pageOf(dataOf(io, reply), "reports");
      reports.push(...items.filter((item) => String(item?.timestamp) === run).map((item) => pick(item, SCAN_FIELDS)));
      if (next && seen.has(next)) throw new CliError("Local Falcon repeated a page.", EXIT.apiFailure);
      if (next) seen.add(next);
      token = next;
    } while (token);
  } catch (error) {
    return { reports, problem: (error as Error).message };
  }
  return { reports, problem: reports.length ? undefined : "None were found for this run." };
}

/** Waits until no run is under way, and prints the scan reports of the last one. */
export async function waitAndPrint(ctx: Ctx, apiKey: string, key: string, o: WaitOptions): Promise<void> {
  const { io } = ctx;
  const { campaign, seen, failure } = await waitForRun(io, apiKey, key, o);
  if (!campaign) {
    const running = stillRunning(key, seen);
    return printAndFail(
      ctx,
      { campaign_key: key, status: "running" },
      failure ? new CliError(`${failure.message}\n${running.message}`, failure.exit) : running,
    );
  }
  if (o.ended && !seen) {
    if (!lastRun(campaign)) {
      io.err("The campaign is not running, and has not run yet.\n");
      return emit(ctx, summaryOf(key, campaign));
    }
    const date = campaign.last_run_date ? `, on ${safeText(String(campaign.last_run_date))}` : "";
    io.err(`The campaign is not running. These are the reports of its last run${date}.\n`);
  }
  const { reports, problem } = await readRunReports(io, apiKey, key, lastRun(campaign), o.interrupt);
  const result = { ...summaryOf(key, campaign), reports };
  // A scan that failed, or is not finished, has no report, and the campaign does not say so. Its number of
  // scans is the one it has now, and can count a map twice that is scanned once.
  const expected = Number(campaign.scans);
  const short = !problem && reports.length < expected;
  if (short) {
    return printAndFail(
      ctx,
      { ...result, scans: expected },
      new CliError(
        `The run is over, but only ${reports.length} of its ${expected} scans ${reports.length === 1 ? "has a report" : "have reports"}. ` +
          `The rest may still be finishing or have failed, or the campaign has changed since or lists more scans than it runs. Do not run it again. To look again: ${waitHint(key)}`,
        EXIT.partlyDone,
      ),
    );
  }
  if (problem) {
    return printAndFail(
      ctx,
      result,
      new CliError(
        `The run is over, but ${reports.length ? "some of its" : "its"} scan reports could not be read. ${problem}\n` +
          `Do not run it again. Read them with: ${suggestion("reports list", "--campaign", key)}`,
        EXIT.partlyDone,
      ),
    );
  }
  io.err(`The run is over. Scan reports: ${reports.length}.\n`);
  await emitSent(ctx, o.interrupt, "The campaign run", result);
}
