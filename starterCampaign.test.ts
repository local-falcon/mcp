import { beforeEach, describe, expect, test } from "bun:test";
import {
  isFreeAccount,
  mayGetStarterSuggestion,
  resetStarterCache,
  starterCampaignSuggestion,
  starterSuggestionFor,
  startNowFor,
} from "./starterCampaign";
import { PRICING_URL, sanitizeAccountResponse } from "./chatgptPolicy";

const NOW = Date.UTC(2026, 11, 6, 21, 0, 0);
const DAY = 86400;

// Shapes as LF.api v2/account returns them (methods/v2/account/method.php).
function freeAccount(over: Record<string, unknown> = {}) {
  return {
    success: true,
    data: {
      email: "new@example.com",
      date_registered: NOW / 1000 - 3600,
      meta: { timezone: "America/New_York" },
      package: [],
      credits: { credit_package_total: 0, credit_package_remaining: 0, total_usable_credits: 174 },
      ...over,
    },
  };
}
function paidAccount(over: Record<string, unknown> = {}) {
  return {
    success: true,
    data: {
      email: "paid@example.com",
      date_registered: NOW / 1000 - 3600,
      package: { name: "Starter", status: "Active" },
      credit_package: { name: "Starter" },
      credits: { credit_package_total: 7500, credit_package_remaining: 7500, total_usable_credits: 7500 },
      ...over,
    },
  };
}
const noScans = { success: true, data: { total: 0, count: 0, reports: [] } };
const oneScan = { success: true, data: { total: 1, count: 1, reports: [{ id: "x" }] } };

beforeEach(() => resetStarterCache());

describe("account classification", () => {
  test("free vs paid", () => {
    expect(isFreeAccount(freeAccount().data)).toBe(true);
    expect(isFreeAccount(paidAccount().data)).toBe(false);
  });

  test("new free account with enough credits qualifies", () => {
    expect(mayGetStarterSuggestion(freeAccount().data, NOW)).toBe(true);
  });

  test("free account short of the 100 credits does not", () => {
    const data = freeAccount({ credits: { credit_package_total: 0, total_usable_credits: 72 } }).data;
    expect(mayGetStarterSuggestion(data, NOW)).toBe(false);
  });

  test("accounts older than 14 days do not", () => {
    expect(mayGetStarterSuggestion(freeAccount({ date_registered: NOW / 1000 - 15 * DAY }).data, NOW)).toBe(false);
  });
});

describe("suggestion copy", () => {
  test("free account, normal profile: states the credits plainly", () => {
    const s = starterCampaignSuggestion(freeAccount().data, "normal", NOW);
    expect(String(s.use_only_if)).toContain("no request in progress");
    expect(String(s.credits)).toContain("174 credits");
    expect(String(s.credits)).toContain("first run uses 100 credits");
    expect(String(s.credits)).toContain("campaign pauses");
    expect(JSON.stringify(s.steps)).toContain('platforms \\"google,chatgpt\\"');
    // NOW is 21:00 UTC = 4:00 PM in New York.
    expect(JSON.stringify(s.steps)).toContain('startDate \\"12/06/2026\\" and startTime \\"4:00 PM\\"');
    expect(JSON.stringify(s.steps)).toContain("Don't also call runLocalFalconCampaign");
    expect(JSON.stringify(s.steps)).toContain('\\"one-time\\"');
    expect(JSON.stringify(s.steps)).toContain("listAllLocalFalconLocations first");
    expect(String(s.credits)).not.toMatch(/recharge/i);
  });

  test("free account, ChatGPT profile: neutral, pricing link only, survives the sanitizer", () => {
    const s = starterCampaignSuggestion(freeAccount().data, "chatgpt");
    expect(String(s.credits)).toContain(PRICING_URL);
    expect(String(s.credits)).not.toMatch(/purchase|buy|upgrade|recharge/i);
    expect(sanitizeAccountResponse(s)).toEqual(s);
  });

  test("paid account: no credit talk", () => {
    const s = starterCampaignSuggestion(paidAccount().data, "normal");
    expect(s.credits).toBeUndefined();
    expect(JSON.stringify(s)).not.toMatch(/174|plan/);
  });
});

describe("startNowFor", () => {
  test("formats now in the account's timezone", () => {
    expect(startNowFor({ meta: { timezone: "America/New_York" } }, NOW)).toEqual({ date: "12/06/2026", time: "4:00 PM" });
    expect(startNowFor({ meta: { timezone: "Asia/Tokyo" } }, NOW)).toEqual({ date: "12/07/2026", time: "6:00 AM" });
  });

  test("no or bad timezone: undefined, and the copy falls back to generic wording", () => {
    expect(startNowFor({}, NOW)).toBeUndefined();
    expect(startNowFor({ meta: { timezone: "Not/AZone" } }, NOW)).toBeUndefined();
    const s = starterCampaignSuggestion({ ...freeAccount().data, meta: {} }, "normal", NOW);
    expect(JSON.stringify(s.steps)).toContain("today's date");
  });
});

describe("starterSuggestionFor", () => {
  const account = async () => freeAccount();
  const failIfCalled = async () => {
    throw new Error("should not be called");
  };

  test("new free account with no scans gets the suggestion", async () => {
    const s = await starterSuggestionFor("k1", freeAccount(), "normal", failIfCalled, async () => noScans, NOW);
    expect(s?.credits).toBeDefined();
  });

  test("an account with a scan gets nothing", async () => {
    expect(await starterSuggestionFor("k2", freeAccount(), "normal", failIfCalled, async () => oneScan, NOW)).toBeUndefined();
  });

  test("a fieldmasked response triggers one small gating fetch", async () => {
    const masks: Array<string | undefined> = [];
    const fetchAccount = async (_k: string, _r?: any, fieldmask?: string) => {
      masks.push(fieldmask);
      return account();
    };
    const s = await starterSuggestionFor("k3", { success: true, data: { email: "x" } }, "normal", fetchAccount, async () => noScans, NOW);
    expect(s).toBeDefined();
    expect(masks).toEqual(["date_registered,package,credit_package,credits,meta"]);
  });

  test("old accounts are cached as not eligible: no repeat gating fetch", async () => {
    let calls = 0;
    const old = async () => {
      calls++;
      return freeAccount({ date_registered: NOW / 1000 - 400 * DAY });
    };
    const masked = { success: true, data: { email: "x" } };
    expect(await starterSuggestionFor("k4", masked, "normal", old, failIfCalled, NOW)).toBeUndefined();
    expect(await starterSuggestionFor("k4", masked, "normal", old, failIfCalled, NOW)).toBeUndefined();
    expect(calls).toBe(1);
  });

  test("failures never break the account call", async () => {
    const boom = async () => {
      throw new Error("API down");
    };
    expect(await starterSuggestionFor("k5", freeAccount(), "normal", boom, boom, NOW)).toBeUndefined();
    expect(await starterSuggestionFor("k6", { success: false }, "normal", boom, boom, NOW)).toBeUndefined();
  });

  test("works with the unwrapped shape fetchLocalFalconReports returns", async () => {
    const unwrappedNone = { total: 0, count: 0, reports: [] };
    const unwrappedSome = { total: 2, count: 1, reports: [{ id: "a" }] };
    expect(await starterSuggestionFor("k8", freeAccount(), "normal", failIfCalled, async () => unwrappedNone, NOW)).toBeDefined();
    expect(await starterSuggestionFor("k9", freeAccount(), "normal", failIfCalled, async () => unwrappedSome, NOW)).toBeUndefined();
  });

  test("unreadable reports response means no suggestion", async () => {
    expect(await starterSuggestionFor("k7", freeAccount(), "normal", failIfCalled, async () => ({}), NOW)).toBeUndefined();
  });
});
