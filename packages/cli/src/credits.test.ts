import { describe, expect, test } from "bun:test";
import { campaignCost, highestCampaignCost, scanCost, type CampaignInput } from "./credits.js";

test("a scan costs one credit for each grid point", () => {
  expect(scanCost(9, false)).toEqual({ credits: 81 });
  expect(scanCost(15, false)).toEqual({ credits: 225 });
});

test("AI Analysis adds about 25 credits", () => {
  expect(scanCost(9, true)).toEqual({ credits: 106, approximate: true });
});

describe("a campaign run", () => {
  const input = (over: Partial<CampaignInput> = {}): CampaignInput => ({
    placeIds: ["a", "b"], keywords: ["x", "y", "z"], grid: 9, platforms: ["google", "gaio"], ...over,
  });
  const one = (over: Partial<CampaignInput>) => campaignCost(input({ placeIds: ["a"], keywords: ["x"], grid: 3, ...over }));

  test("is every location, keyword and platform", () => {
    expect(campaignCost(input())).toEqual({ scans: 12, credits: 972 });
  });

  test("a location's own grid and platforms change only that location", () => {
    expect(campaignCost(input({ locations: { b: { grid: 5 } } }))).toEqual({ scans: 12, credits: 486 + 150 });
    expect(campaignCost(input({ locations: { b: { platforms: ["chatgpt"] } } }))).toEqual({ scans: 9, credits: 486 + 243 });
  });

  test("AI Analysis is added to every scan", () => {
    expect(campaignCost(input({ ai: true }))).toEqual({ scans: 12, credits: 972 + 300, approximate: true });
  });

  test("keywords run only on the platforms of their type", () => {
    const platforms = ["native", "gaio", "chatgpt"];
    expect(one({ platforms, keywordType: "traditional" })).toEqual({ scans: 1, credits: 9 });
    expect(one({ platforms, keywordType: "ai" })).toEqual({ scans: 2, credits: 18 });
    expect(one({ platforms, keywordType: "both" })).toEqual({ scans: 3, credits: 27 });
  });

  test("no platforms is each location's own map", () => {
    expect(one({ platforms: undefined })).toEqual({ scans: 1, credits: 9 });
  });

  test.each([
    [["google", "apple"], 2, undefined], [["native", "google"], 2, true], [["native", "apple"], 2, true],
    // A location's own map is one of the two, so it is not a third.
    [["native", "google", "apple"], 2, undefined], [["google", "google"], 1, undefined],
  ])("%p is %d scans", (platforms, scans, approximate) => {
    const cost = one({ platforms });
    expect(cost).toMatchObject({ scans, credits: scans * 9 });
    expect(cost.approximate).toBe(approximate as true);
  });
});

test("the highest cost of a location takes each setting that may not have been applied at its higher value", () => {
  const input: CampaignInput = { placeIds: ["a"], keywords: ["x"], grid: 9, platforms: ["google", "gaio"], locations: { a: { grid: 3, platforms: ["google"] } } };
  const highest = (...settings: string[]) => highestCampaignCost(input, settings.map((setting) => ({ placeId: "a", setting }))).credits;
  expect(campaignCost(input).credits).toBe(9);
  expect(highest("grid")).toBe(81);
  expect(highest("platforms")).toBe(18);
  expect(highest("grid", "platforms")).toBe(162);
  expect(highest("something new")).toBe(162);
});
