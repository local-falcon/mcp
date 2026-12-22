/**
 * Where a new account stands (saved locations, connected Google accounts) and
 * the one next step that fits, returned as an `account_setup` block of response
 * data on an empty location list and on account information.
 *
 * It is response data: no tool name, description or schema depends on it. The
 * text is the same for every client, the ChatGPT profile included, so it carries
 * no plan, pricing, upgrade or purchase wording.
 *
 * An account with no saved locations can be a valid account, so the text says
 * "no saved locations" and never that the account is not set up.
 *
 * The block is an extra. Building it never throws and never holds a reply up for
 * more than LOOKUP_LIMIT_MS; when a fact can't be found out in that time, the
 * reply goes out without it.
 */

import { googleConnections, type GoogleConnections } from "./googleConnect.js";
import { fetchAllLocalFalconLocations } from "./localfalcon.js";

export type SetupFacts = {
  savedLocations?: number;
  google?: GoogleConnections;
  /** Which reply the block is for: the location list, or account information. */
  context: "locations" | "account";
};

export type SetupState = "nothing_connected" | "google_without_profiles" | "import_pending" | "no_google";

const HOW =
  "Use this to choose the next step for what the user asked. If they have no request yet, offer next_step. Don't read this block out to the user.";

const NEXT_STEP: Record<SetupState, string> = {
  nothing_connected:
    "This account has no saved locations yet. If the user manages the business's Google Business Profile, start with connect_url: they choose their Google account on Google's own screen, tick the box that gives Local Falcon access to their Business Profiles, and their profiles are imported within a few minutes. Connecting uses no credits. Otherwise find the business with searchForLocalFalconBusinessLocation (searches usually use 2 credits; new accounts get a few free) and save it with saveLocalFalconBusinessLocationToAccount. Once a business is saved, offer an AI visibility check first: how it shows up in ChatGPT, Gemini and Google's AI results, and on the map. The Business Profile tools (reviews, posts, profile details) are how to improve what that check finds.",
  google_without_profiles:
    "A Google account is connected, but no Business Profiles came from it. If it was connected in the last few minutes, the import may still be running: list the saved locations again shortly. Otherwise, either the box giving Local Falcon access to Business Profiles was left unticked, or this Google account doesn't manage the business. Either way, give the user connect_url and ask them to choose the Google account that manages the business and tick that box. To scan a business without its Business Profile, find it with searchForLocalFalconBusinessLocation (searches usually use 2 credits; new accounts get a few free) and save it.",
  import_pending:
    "Business Profiles from the connected Google account are still being imported. List the saved locations again in a minute or two.",
  no_google:
    "AI visibility and map scans work for the saved businesses. When they show weak visibility, the Business Profile tools (reviews, posts, profile details) are how to act on it. Those need the Google account that manages the profile: when the user wants them, give them connect_url.",
};

/** The account's state, or undefined when it is set up or a fact is missing. */
export function setupState({ savedLocations, google, context }: SetupFacts): SetupState | undefined {
  if (savedLocations === undefined || google === undefined) return undefined;
  if (savedLocations > 0) return google.accounts.length === 0 && context === "account" ? "no_google" : undefined;
  if (google.accounts.length === 0) return "nothing_connected";
  return google.accounts.some((account) => Number(account.locations) > 0) ? "import_pending" : "google_without_profiles";
}

/** The account_setup block, or undefined when the account is set up or a fact is missing. */
export function accountSetupBlock(facts: SetupFacts): Record<string, unknown> | undefined {
  const state = setupState(facts);
  if (!state) return undefined;
  const { savedLocations, google } = facts;

  const block: Record<string, unknown> = {
    state,
    saved_locations: savedLocations,
    google_accounts: google!.accounts.map(({ email, locations }) => (locations === undefined ? { email } : { email, locations })),
  };
  if (google!.connectUrl && state !== "import_pending") block.connect_url = google!.connectUrl;
  block.next_step = NEXT_STEP[state];
  block.how = HOW;
  return block;
}

// ── Looking the facts up ────────────────────────────────────────────────────

const LOOKUP_LIMIT_MS = 5000;

/** The lookup's result, or undefined when it fails or takes longer than LOOKUP_LIMIT_MS. */
async function withinLimit<T>(lookup: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookup,
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), LOOKUP_LIMIT_MS); }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

const REMEMBER_MS = 60 * 60 * 1000;
const REMEMBER_MAX = 5000;

/** Keys something is true of, for an hour. Capped; cleared when full. */
class RememberedKeys {
  private readonly until = new Map<string, number>();
  has(apiKey: string, nowMs: number): boolean {
    return (this.until.get(apiKey) ?? 0) > nowMs;
  }
  add(apiKey: string, nowMs: number): void {
    if (this.until.size >= REMEMBER_MAX) this.until.clear();
    this.until.set(apiKey, nowMs + REMEMBER_MS);
  }
  clear(): void {
    this.until.clear();
  }
}

// Accounts with a saved location and a connected Google account: account
// information does not ask for their location count again.
const setUp = new RememberedKeys();
// Accounts with a saved location: a search of their list that finds nothing does
// not check the whole account again.
const hasLocations = new RememberedKeys();

/** Exposed for tests. */
export function resetSetupCache(): void {
  setUp.clear();
  hasLocations.clear();
}

/** How many locations a location-list reply says the account has, or undefined when it does not say. */
function savedLocationsIn(listResponse: any): number | undefined {
  if (listResponse?.success !== true) return undefined;
  const { total, locations } = listResponse.data ?? {};
  if (typeof total === "number") return total;
  return Array.isArray(locations) && locations.length === 0 ? 0 : undefined;
}

/** How many locations the whole account has, whatever a list was narrowed by. */
const countSavedLocations = async (apiKey: string): Promise<number | undefined> =>
  savedLocationsIn(await fetchAllLocalFalconLocations(apiKey, "", "", "1"));

/**
 * The block for the first page of a location list. A narrowed list (a search, or
 * only the Google-connected locations) that finds nothing says nothing about the
 * account, so the whole account is counted first. Never throws.
 */
export async function setupForEmptyList(
  apiKey: string,
  listResponse: any,
  narrowed: boolean,
  nowMs: number = Date.now()
): Promise<Record<string, unknown> | undefined> {
  if (!apiKey || savedLocationsIn(listResponse) !== 0) return undefined;
  if (narrowed && hasLocations.has(apiKey, nowMs)) return undefined;
  // One limit for both lookups.
  return withinLimit((async () => {
    if (narrowed) {
      const savedLocations = await countSavedLocations(apiKey);
      if (savedLocations) hasLocations.add(apiKey, nowMs);
      if (savedLocations !== 0) return undefined;
    }
    return blockFor({ savedLocations: 0, google: await googleConnections(apiKey), context: "locations" });
  })());
}

/**
 * The block for account information, from the Google lookup the caller already
 * started. The location count is looked up alongside it, so the two waits
 * overlap. Never throws.
 */
export async function setupForAccount(
  apiKey: string,
  googleLookup: Promise<GoogleConnections | undefined>,
  nowMs: number = Date.now()
): Promise<Record<string, unknown> | undefined> {
  if (!apiKey || setUp.has(apiKey, nowMs)) return undefined;
  const [google, savedLocations] = await Promise.all([
    withinLimit(googleLookup),
    withinLimit(countSavedLocations(apiKey)),
  ]);
  if (google && savedLocations !== undefined && savedLocations > 0 && google.accounts.length > 0) setUp.add(apiKey, nowMs);
  return blockFor({ savedLocations, google, context: "account" });
}

/** A reply without a usable link counts as a failed lookup: the text tells the user to open the link. */
function blockFor(facts: SetupFacts): Record<string, unknown> | undefined {
  return facts.google?.connectUrl ? accountSetupBlock(facts) : undefined;
}

/** Adds the block as the first key of a reply. Without a block, or for anything but a plain object, the reply is returned as it came. */
export function withAccountSetup<T>(reply: T, block: Record<string, unknown> | undefined): T {
  if (!block || !reply || typeof reply !== "object" || Array.isArray(reply)) return reply;
  return { account_setup: block, ...reply };
}
