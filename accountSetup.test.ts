import { describe, expect, test } from "bun:test";
import { accountSetupBlock, SEARCH_CREDITS, setupState, type SetupFacts, type SetupState } from "./accountSetup";

// The summary is built from facts alone: nothing here calls the Local Falcon API.
const CONNECT_URL = "https://app.localfalcon.com/oauth-v2/connect?t=abc123.1765400000.0f0f0f";
const google = (...accounts: Array<{ email: string; locations?: string | number }>) => ({ connectUrl: CONNECT_URL, accounts });
const NONE = google();
const NO_PROFILES = google({ email: "owner@example.com", locations: 0 }, { email: "other@example.com" });
const WITH_PROFILES = google({ email: "owner@example.com", locations: 0 }, { email: "other@example.com", locations: 4 });

const FACTS: Record<SetupState, SetupFacts> = {
  nothing_connected: { savedLocations: 0, google: NONE, context: "locations" },
  google_without_profiles: { savedLocations: 0, google: NO_PROFILES, context: "locations" },
  import_pending: { savedLocations: 0, google: WITH_PROFILES, context: "locations" },
  no_google: { savedLocations: 3, google: NONE, context: "account" },
};
const STATES = Object.keys(FACTS) as SetupState[];
/** Every sentence a state can produce, the low-credits line included. The link itself is not copy. */
const textOf = (state: SetupState) => {
  const { connect_url, ...block } = accountSetupBlock({ ...FACTS[state], credits: 0 })!;
  return JSON.stringify(block);
};

describe("setupState", () => {
  test("no saved locations and no Google account: nothing_connected", () => {
    expect(setupState(FACTS.nothing_connected)).toBe("nothing_connected");
    expect(setupState({ ...FACTS.nothing_connected, context: "account" })).toBe("nothing_connected");
  });

  test("no saved locations and Google accounts that brought none: google_without_profiles", () => {
    expect(setupState(FACTS.google_without_profiles)).toBe("google_without_profiles");
    expect(setupState({ savedLocations: 0, google: google({ email: "a@example.com", locations: "0" }), context: "account" })).toBe("google_without_profiles");
  });

  test("no saved locations and a Google account with some: import_pending", () => {
    expect(setupState(FACTS.import_pending)).toBe("import_pending");
    expect(setupState({ savedLocations: 0, google: google({ email: "a@example.com", locations: "2" }), context: "account" })).toBe("import_pending");
  });

  test("saved locations and no Google account: no_google on account information only", () => {
    expect(setupState(FACTS.no_google)).toBe("no_google");
    expect(setupState({ ...FACTS.no_google, context: "locations" })).toBeUndefined();
  });

  test("saved locations and a Google account: set up", () => {
    for (const context of ["locations", "account"] as const) {
      expect(setupState({ savedLocations: 3, google: NO_PROFILES, context })).toBeUndefined();
      expect(accountSetupBlock({ savedLocations: 3, google: NO_PROFILES, context })).toBeUndefined();
    }
  });

  test("an unknown fact is never guessed at", () => {
    expect(setupState({ google: NONE, context: "account" })).toBeUndefined();
    expect(setupState({ savedLocations: 0, context: "account" })).toBeUndefined();
  });
});

describe("accountSetupBlock", () => {
  test("the keys are in reading order, and each account shows its email and location count", () => {
    const block = accountSetupBlock({ ...FACTS.google_without_profiles, credits: 1 })!;
    expect(Object.keys(block)).toEqual(["state", "saved_locations", "google_accounts", "credits", "connect_url", "next_step", "how"]);
    expect(block.state).toBe("google_without_profiles");
    expect(block.saved_locations).toBe(0);
    expect(block.google_accounts).toEqual([{ email: "owner@example.com", locations: 0 }, { email: "other@example.com" }]);
    expect(block.connect_url).toBe(CONNECT_URL);
  });

  test("the approved text of every state", () => {
    const next = (state: SetupState) => accountSetupBlock(FACTS[state])!.next_step;
    expect(next("nothing_connected")).toBe("This account has no saved locations yet. If the user manages the business's Google Business Profile, start with connect_url: they choose their Google account on Google's own screen, tick the box that gives Local Falcon access to their Business Profiles, and their profiles are imported within a few minutes. Connecting uses no credits. Otherwise find the business with searchForLocalFalconBusinessLocation (2 credits per search) and save it with saveLocalFalconBusinessLocationToAccount. Once a business is saved, offer an AI visibility check first: how it shows up in ChatGPT, Gemini and Google's AI results, and on the map. The Business Profile tools (reviews, posts, profile details) are how to improve what that check finds.");
    expect(next("google_without_profiles")).toBe("A Google account is connected, but no Business Profiles came from it. If it was connected in the last few minutes, the import may still be running: list the saved locations again shortly. Otherwise, either the box giving Local Falcon access to Business Profiles was left unticked, or this Google account doesn't manage the business. Either way, give the user connect_url and ask them to choose the Google account that manages the business and tick that box. To scan a business without its Business Profile, find it with searchForLocalFalconBusinessLocation (2 credits per search) and save it.");
    expect(next("import_pending")).toBe("Business Profiles from the connected Google account are still being imported. List the saved locations again in a minute or two.");
    expect(next("no_google")).toBe("AI visibility and map scans work for the saved businesses. When they show weak visibility, the Business Profile tools (reviews, posts, profile details) are how to act on it. Those need the Google account that manages the profile: when the user wants them, give them connect_url.");
    for (const state of STATES) {
      expect(accountSetupBlock(FACTS[state])!.how).toBe("Use this to choose the next step for what the user asked. If they have no request yet, offer next_step. Don't read this block out to the user.");
    }
  });

  test("a just-connected account hears that the import may still be running before anything else is suggested", () => {
    const step = String(accountSetupBlock(FACTS.google_without_profiles)!.next_step);
    expect(step).toContain("import may still be running");
    expect(step.indexOf("import may still be running")).toBeLessThan(step.indexOf("unticked"));
  });

  test("connecting Google comes before a search, and the AI visibility check is named", () => {
    const step = String(accountSetupBlock(FACTS.nothing_connected)!.next_step);
    expect(step.indexOf("connect_url")).toBeLessThan(step.indexOf("searchForLocalFalconBusinessLocation"));
    expect(step).toContain("AI visibility");
  });

  for (const state of STATES) {
    test(`${state}: no purchase wording, no claim that Business Profile tools are free, no "not set up"`, () => {
      const text = textOf(state);
      expect(text).not.toMatch(/plan|pricing|upgrade|purchase|buy|recharge/i);
      expect(text).not.toMatch(/business profile[^.]*(free|no credits)/i);
      expect(text).not.toMatch(/no businesses|not set up/i);
    });
  }

  test("connect_url is left out when there is none, and while an import is running", () => {
    expect(accountSetupBlock({ savedLocations: 0, google: { accounts: [] }, context: "account" })).not.toHaveProperty("connect_url");
    expect(accountSetupBlock(FACTS.import_pending)).not.toHaveProperty("connect_url");
    expect(accountSetupBlock(FACTS.no_google)!.connect_url).toBe(CONNECT_URL);
  });

  test("the credits line appears only when a suggested search can't be paid for", () => {
    for (const state of ["nothing_connected", "google_without_profiles"] as const) {
      expect(accountSetupBlock({ ...FACTS[state], credits: 0 })!.credits)
        .toBe("This account has 0 credits, so a business search (2 credits) can't run right now. Connecting a Google account uses no credits.");
      expect(accountSetupBlock({ ...FACTS[state], credits: SEARCH_CREDITS })).not.toHaveProperty("credits");
      expect(accountSetupBlock(FACTS[state])).not.toHaveProperty("credits");
    }
    for (const state of ["import_pending", "no_google"] as const) {
      expect(accountSetupBlock({ ...FACTS[state], credits: 0 })).not.toHaveProperty("credits");
    }
  });
});
