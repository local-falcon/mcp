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
 */

import type { GoogleConnections } from "./googleConnect.js";

/** Credits one business search uses. */
export const SEARCH_CREDITS = 2;

export type SetupFacts = {
  savedLocations?: number;
  google?: GoogleConnections;
  credits?: number;
  /** Which reply the block is for: the location list, or account information. */
  context: "locations" | "account";
};

export type SetupState = "nothing_connected" | "google_without_profiles" | "import_pending" | "no_google";

const HOW =
  "Use this to choose the next step for what the user asked. If they have no request yet, offer next_step. Don't read this block out to the user.";

const NEXT_STEP: Record<SetupState, string> = {
  nothing_connected:
    "This account has no saved locations yet. If the user manages the business's Google Business Profile, start with connect_url: they choose their Google account on Google's own screen, tick the box that gives Local Falcon access to their Business Profiles, and their profiles are imported within a few minutes. Connecting uses no credits. Otherwise find the business with searchForLocalFalconBusinessLocation (2 credits per search) and save it with saveLocalFalconBusinessLocationToAccount. Once a business is saved, offer an AI visibility check first: how it shows up in ChatGPT, Gemini and Google's AI results, and on the map. The Business Profile tools (reviews, posts, profile details) are how to improve what that check finds.",
  google_without_profiles:
    "A Google account is connected, but no Business Profiles came from it. If it was connected in the last few minutes, the import may still be running: list the saved locations again shortly. Otherwise, either the box giving Local Falcon access to Business Profiles was left unticked, or this Google account doesn't manage the business. Either way, give the user connect_url and ask them to choose the Google account that manages the business and tick that box. To scan a business without its Business Profile, find it with searchForLocalFalconBusinessLocation (2 credits per search) and save it.",
  import_pending:
    "Business Profiles from the connected Google account are still being imported. List the saved locations again in a minute or two.",
  no_google:
    "AI visibility and map scans work for the saved businesses. When they show weak visibility, the Business Profile tools (reviews, posts, profile details) are how to act on it. Those need the Google account that manages the profile: when the user wants them, give them connect_url.",
};

/** States whose next step suggests a business search. */
const SUGGESTS_SEARCH = new Set<SetupState>(["nothing_connected", "google_without_profiles"]);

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
  const { savedLocations, google, credits } = facts;

  const block: Record<string, unknown> = {
    state,
    saved_locations: savedLocations,
    google_accounts: google!.accounts.map(({ email, locations }) => (locations === undefined ? { email } : { email, locations })),
  };
  if (credits !== undefined && credits < SEARCH_CREDITS && SUGGESTS_SEARCH.has(state)) {
    block.credits = `This account has ${credits} credits, so a business search (${SEARCH_CREDITS} credits) can't run right now. Connecting a Google account uses no credits.`;
  }
  if (google!.connectUrl && state !== "import_pending") block.connect_url = google!.connectUrl;
  block.next_step = NEXT_STEP[state];
  block.how = HOW;
  return block;
}
