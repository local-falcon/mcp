/**
 * A starter-campaign suggestion for brand-new accounts with no scans yet,
 * returned as runtime data in viewLocalFalconAccountInformation's response.
 *
 * Deliberately data, not listing metadata: no tool name, description, schema,
 * server instruction or skill file changes, so no directory re-review.
 *
 * The AI app usually already knows why it suggested Local Falcon and carries
 * on with that task once connected, so the suggestion says outright to use it
 * only when the user has no request in progress.
 *
 * Facts behind the copy (verified Dec 6, 2026; see the PR):
 * - First run: two 25-point scans (5x5, one keyword, Google Maps + ChatGPT)
 *   plus 25 credits of AI analysis each = 100. The campaign report and its AI
 *   summary are free (LF.data campaign-reports.php inserts no credit row).
 * - A start date in the past makes LF schedule the first automatic run one
 *   frequency step out (get_next_run_date), so runLocalFalconCampaign then
 *   runs it once now, with no double run. A future start that is more than
 *   3 hours away plus a manual run would run twice.
 * - A later run with too few credits is skipped whole and the campaign is
 *   paused (LF.internal v3/campaigns/run.php), unless Auto Recharge with a
 *   saved card covers it. Campaigns created from ChatGPT block recharge.
 */

import type { McpProfile } from "./chatgptPolicy.js";
import { PRICING_URL } from "./chatgptPolicy.js";

export const STARTER_RUN_CREDITS = 100;
const NEW_ACCOUNT_DAYS = 14;

/** No plan: LF.api v2/account returns `package` as an empty array and no credit package. */
export function isFreeAccount(data: any): boolean {
  if (!data || typeof data !== "object") return false;
  const pkg = data.package;
  const noPackage = pkg === undefined || pkg === null || (Array.isArray(pkg) && pkg.length === 0);
  const packageCredits = Number(data.credits?.credit_package_total ?? 0);
  return noPackage && !data.credit_package && packageCredits === 0;
}

/** Registered in the last NEW_ACCOUNT_DAYS days (date_registered is unix seconds). */
export function isNewAccount(data: any, nowMs: number = Date.now()): boolean {
  const registered = Number(data?.date_registered);
  if (!Number.isFinite(registered) || registered <= 0) return false;
  return nowMs / 1000 - registered <= NEW_ACCOUNT_DAYS * 86400;
}

export function usableCredits(data: any): number {
  const n = Number(data?.credits?.total_usable_credits);
  return Number.isFinite(n) ? n : 0;
}

/** Account fields the decision needs; fetched with this fieldmask when the caller's own fieldmask hid them. */
export const GATING_FIELDMASK = "date_registered,package,credit_package,credits";

export function hasGatingFields(data: any): boolean {
  return !!data && typeof data === "object" && "date_registered" in data && "credits" in data;
}

/** Should this account get the suggestion at all (before checking for scans)? */
export function mayGetStarterSuggestion(data: any, nowMs: number = Date.now()): boolean {
  if (!isNewAccount(data, nowMs)) return false;
  // A free account that can't afford the first run gets nothing to act on.
  if (isFreeAccount(data) && usableCredits(data) < STARTER_RUN_CREDITS) return false;
  return true;
}

/** The getting_started object added to the account response. */
export function starterCampaignSuggestion(data: any, profile: McpProfile): Record<string, unknown> {
  const suggestion: Record<string, unknown> = {
    use_only_if:
      "The user has no request in progress. If they connected Local Falcon to do something specific, do that instead and don't mention this.",
    suggestion:
      "This account is new and has no scans yet. A good first step is a starter campaign for one of the user's business locations: one keyword, a 5x5 grid, Google Maps and ChatGPT, AI analysis on, running monthly. Each run gives a scan report with AI analysis for each platform, plus a campaign report that compares them side by side, which shows gaps such as being visible on Google Maps but not in ChatGPT.",
    steps: [
      "If the business isn't saved yet: searchForLocalFalconBusinessLocation (2 credits per search), then saveLocalFalconBusinessLocationToAccount.",
      'createLocalFalconCampaign with gridSize "5", platforms "google,chatgpt", aiAnalysis true, frequency "monthly", one keyword the business wants to be found for, a radius that fits how far its customers travel, startDate set to yesterday\'s date (MM/DD/YYYY) and startTime "12:00 AM". A start date in the past schedules the next automatic run about a month out.',
      "Then call runLocalFalconCampaign once to run it now. Don't call it more than once.",
    ],
  };

  if (isFreeAccount(data)) {
    const credits = usableCredits(data);
    suggestion.credits =
      profile === "chatgpt"
        ? `This account has ${credits} credits and no plan. The first run uses ${STARTER_RUN_CREDITS} credits: two 25-point scans plus 25 credits of AI analysis for each scan. The campaign report and its AI summary use no credits. Each later monthly run also needs ${STARTER_RUN_CREDITS} credits; when the balance is lower, that run is skipped and the campaign is paused. Plans and credit information: ${PRICING_URL}. State these facts before creating the campaign.`
        : `This account has ${credits} credits and no plan. The first run uses ${STARTER_RUN_CREDITS} credits: two 25-point scans plus 25 credits of AI analysis for each scan. The campaign report and its AI summary use no credits. Each later monthly run also needs ${STARTER_RUN_CREDITS} credits; when the balance is lower, that run is skipped and the campaign pauses until credits are added with a plan or a credit purchase (or Auto Recharge, if the account has it on with a saved card). Tell the user this plainly before creating the campaign.`;
  }

  return suggestion;
}

/**
 * True when a scan-report list shows at least one scan, or can't be read.
 * Accepts fetchLocalFalconReports' unwrapped `{ total, reports }` as well as
 * the raw LF.api v1/reports envelope `{ success, data: { total, reports } }`.
 */
export function hasAnyScans(reportsResponse: any): boolean {
  const data =
    reportsResponse && typeof reportsResponse === "object" && ("reports" in reportsResponse || "total" in reportsResponse)
      ? reportsResponse
      : reportsResponse?.data;
  if (!data || typeof data !== "object") return true; // unknown: don't suggest
  const total = Number(data.total);
  if (Number.isFinite(total)) return total > 0;
  return Array.isArray(data.reports) ? data.reports.length > 0 : true;
}

type AccountFetcher = (apiKey: string, returnField?: any, fieldmask?: string) => Promise<any>;
type ReportsFetcher = (apiKey: string, limit?: string) => Promise<any>;

// Accounts already known not to qualify (older than NEW_ACCOUNT_DAYS, or a
// free account short of credits), so a fieldmasked account call doesn't cost
// a second gating call every time. Capped; entries expire after an hour.
const notEligible = new Map<string, number>();
const NOT_ELIGIBLE_TTL_MS = 60 * 60 * 1000;
const NOT_ELIGIBLE_MAX = 5000;

function markNotEligible(apiKey: string, nowMs: number): void {
  if (notEligible.size >= NOT_ELIGIBLE_MAX) notEligible.clear();
  notEligible.set(apiKey, nowMs + NOT_ELIGIBLE_TTL_MS);
}

/** Exposed for tests. */
export function resetStarterCache(): void {
  notEligible.clear();
}

/**
 * The getting_started object for this account, or undefined. Never throws:
 * any failure just means no suggestion, never a failed account call.
 */
export async function starterSuggestionFor(
  apiKey: string,
  accountResponse: any,
  profile: McpProfile,
  fetchAccount: AccountFetcher,
  fetchReports: ReportsFetcher,
  nowMs: number = Date.now()
): Promise<Record<string, unknown> | undefined> {
  try {
    if (!apiKey || accountResponse?.success === false) return undefined;
    const until = notEligible.get(apiKey);
    if (until && until > nowMs) return undefined;

    let data = accountResponse?.data;
    if (!hasGatingFields(data)) {
      const gating = await fetchAccount(apiKey, undefined, GATING_FIELDMASK);
      data = gating?.data;
      if (!hasGatingFields(data)) return undefined;
    }

    if (!mayGetStarterSuggestion(data, nowMs)) {
      markNotEligible(apiKey, nowMs);
      return undefined;
    }

    if (hasAnyScans(await fetchReports(apiKey, "1"))) return undefined;

    return starterCampaignSuggestion(data, profile);
  } catch {
    return undefined;
  }
}
