import { readFileSync } from "node:fs";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// The wording clients read from tools/list. Each string here was approved as
// written, so it is pinned whole: a reworded description changes what an AI
// app does, and the ChatGPT listing is re-checked whenever a tool definition
// changes. External I/O is replaced at the HTTP boundary: no test can reach
// the live API.
type Recorded = { url: string; fields: Record<string, string> };
const requests: Recorded[] = [];
mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { body?: unknown }) => {
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) fields[key] = String(value);
    }
    requests.push({ url: String(url), fields });
    const text = JSON.stringify({ success: true, data: {} });
    return { ok: true, status: 200, json: async () => JSON.parse(text), text: async () => text };
  },
}));
const { getServer } = await import("./server");
const { runWithRequestSource } = await import("./requestSource");

const active: Array<{ client: Client; server: ReturnType<typeof getServer> }> = [];

async function connect(profile: "normal" | "chatgpt") {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: profile === "chatgpt" ? "chatgpt" : "claude", tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey: "test-only" }]])));
  const client = new Client({ name: "tool-wording-test", version: "1" }, {});
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  active.push({ client, server });
  return client;
}

afterEach(async () => {
  for (const { client, server } of active.splice(0)) {
    await client.close();
    await server.close();
  }
  requests.length = 0;
});

async function toolsOf(profile: "normal" | "chatgpt") {
  const { tools } = await (await connect(profile)).listTools();
  return { tools, tool: (name: string): any => tools.find(t => t.name === name) };
}
/** A nullable field is published as anyOf [the type, null]; this returns the typed branch. */
function typed(property: any): any {
  return property.anyOf ? property.anyOf.find((branch: any) => branch.type !== "null") : property;
}

const LIST_SAVED =
  "Lists the business locations saved in this Local Falcon account, with their Place IDs. Start here whenever you need a business's Place ID or want to know which businesses the account has: it is instant and uses no credits. Filter by name, address, Place ID or store code with query, and use gbpLinked to list only the locations connected to Google Business Profile. Returns 10 locations per page by default; set limit (up to 100) for larger pages and pass the returned next_token as nextToken for the next page.";
const FIND_ON_GOOGLE =
  "Searches Google's public business listings to find the Place ID of a business that is NOT yet saved in this account. It does not list the account's own locations or its connected Google Business Profiles: use listAllLocalFalconLocations for those. Use it only after checking listAllLocalFalconLocations and previous scan reports. Returns several possible matches; confirm the right business before scanning. For accounts without On-Demand API access this automatically uses the standard business search, which costs 2 Local Falcon credits.";
const SEARCH_MAPS =
  "Searches Google Maps or Apple Maps for a business that is not yet saved in this account. Check listAllLocalFalconLocations first: businesses already saved are left out of these results, and finding them there uses no credits. Returns a list of locations that match the search term. Costs exactly 2 existing Local Falcon credits per successful search. Make search settings and existing-credit use clear before execution. Obtain confirmation only if the user has not already explicitly approved this search and settings; do not require a redundant second confirmation.";
const REVIEWS_LIMIT =
  "Page size: reviews to return per location in this call, 1 to 50 (default 20). This is not a limit on how many reviews can be read: when more exist, the reply includes next_token; pass it as nextToken for the next page. A value above 50 returns 50.";
const POST_TOPIC_TYPE = "Post type, 'create' only. Defaults to STANDARD. EVENT requires event; OFFER requires both event and offer.";
const POST_EVENT =
  "Event details. Required when topicType is EVENT or OFFER. Fields: title (required), start_date and end_date (required, YYYY-MM-DD), start_time and end_time (optional, HH:MM).";
const POST_OFFER =
  "Offer details. Required when topicType is OFFER, together with event. Give at least one of coupon_code, redeem_online_url, terms_conditions.";

// The tool names before this wording change. None may be added, removed or renamed by it.
const TOOL_NAMES = [
  "addLocationsToFalconGuard", "createLocalFalconCampaign", "getLocalFalconCampaignReport", "getLocalFalconCompetitorReport",
  "getLocalFalconCompetitorReports", "getLocalFalconFeedback", "getLocalFalconGbpAttributes", "getLocalFalconGbpAvailableActionTypes",
  "getLocalFalconGbpAvailableAttributes", "getLocalFalconGbpGoogleUpdates", "getLocalFalconGbpPerformanceMetrics", "getLocalFalconGbpProfile",
  "getLocalFalconGbpVerificationStatus", "getLocalFalconGoogleBusinessLocations", "getLocalFalconGrid", "getLocalFalconGuardReport",
  "getLocalFalconKeywordAtCoordinate", "getLocalFalconKeywordReport", "getLocalFalconKnowledgeBaseArticle", "getLocalFalconLocationReport",
  "getLocalFalconRankingAtCoordinate", "getLocalFalconReport", "getLocalFalconReviewsAnalysisReport", "getLocalFalconTrendReport",
  "listAllLocalFalconLocations", "listLocalFalconAutoScans", "listLocalFalconCampaignReports", "listLocalFalconFeedback",
  "listLocalFalconGbpActionLinks", "listLocalFalconGbpCustomerMedia", "listLocalFalconGbpMedia", "listLocalFalconGbpPosts",
  "listLocalFalconGbpReviews", "listLocalFalconGbpServices", "listLocalFalconGuardReports", "listLocalFalconKeywordReports",
  "listLocalFalconLocationGroups", "listLocalFalconLocationReports", "listLocalFalconReviewsAnalysisReports", "listLocalFalconScanReports",
  "listLocalFalconTrendReports", "manageLocalFalconGbpActionLinks", "manageLocalFalconGbpMedia", "manageLocalFalconGbpPosts",
  "manageLocalFalconGbpReviewReplies", "manageLocalFalconGbpServices", "pauseFalconGuardProtection", "pauseLocalFalconCampaign",
  "reactivateLocalFalconCampaign", "removeFalconGuardProtection", "resumeFalconGuardProtection", "resumeLocalFalconCampaign",
  "runLocalFalconCampaign", "runLocalFalconScan", "saveLocalFalconBusinessLocationToAccount", "searchForLocalFalconBusinessLocation",
  "searchLocalFalconGbpCategories", "searchLocalFalconGbpChains", "searchLocalFalconKnowledgeBase", "submitLocalFalconFeedback",
  "updateLocalFalconCampaign", "updateLocalFalconGbpProfile", "viewLocalFalconAccountInformation",
];
const CHATGPT_EXCLUDED = ["getLocalFalconGoogleBusinessLocations", "getLocalFalconRankingAtCoordinate", "getLocalFalconKeywordAtCoordinate"];
// The tools whose wording changed and that the ChatGPT profile also registers.
const CHANGED_ON_CHATGPT = ["listAllLocalFalconLocations", "searchForLocalFalconBusinessLocation", "listLocalFalconGbpReviews", "getLocalFalconReport", "manageLocalFalconGbpPosts"];

describe("the approved tool wording", () => {
  test("the three location tools say what each is for", async () => {
    const { tool } = await toolsOf("normal");

    const saved = tool("listAllLocalFalconLocations");
    expect(saved.description).toBe(LIST_SAVED);
    expect(saved.description).toContain("uses no credits");
    expect(saved.description).toContain("gbpLinked");
    expect(saved.annotations.title).toBe("List Saved Locations");

    const google = tool("getLocalFalconGoogleBusinessLocations");
    expect(google.description).toBe(FIND_ON_GOOGLE);
    expect(google.description).toContain("NOT yet saved in this account");
    expect(google.annotations.title).toBe("Find a Business on Google (Not Saved Yet)");

    const maps = tool("searchForLocalFalconBusinessLocation");
    expect(maps.description).toBe(SEARCH_MAPS);
    expect(maps.description).toContain("already saved are left out");
    // These three sentences were approved for the ChatGPT listing and stay as they were.
    expect(maps.description).toMatch(/Costs exactly 2 existing Local Falcon credits per successful search\. Make search settings and existing-credit use clear before execution\. Obtain confirmation only if the user has not already explicitly approved this search and settings; do not require a redundant second confirmation\.$/);
    expect(maps.annotations.title).toBe("Search Google or Apple Maps for a Business");
  });

  test("the reviews limit is described as a page size and still accepts 100", async () => {
    for (const profile of ["normal", "chatgpt"] as const) {
      const client = await connect(profile);
      const reviews: any = (await client.listTools()).tools.find(t => t.name === "listLocalFalconGbpReviews");
      const limit = reviews.inputSchema.properties.limit;
      expect(limit.description).toBe(REVIEWS_LIMIT);
      expect(limit.description.startsWith("Page size:")).toBe(true);
      expect(typed(limit).minimum).toBe(1);
      expect(typed(limit).maximum).toBe(100);

      const result: any = await client.callTool({ name: "listLocalFalconGbpReviews", arguments: { placeId: "ChIJ-test-place", limit: 100 } });
      expect(result.isError).toBeUndefined();
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toContain("/gbp/reviews/");
      expect(requests[0].fields.limit).toBe("100");
      requests.length = 0;
    }
  });

  test("the AI scan field list names bps", async () => {
    const { tool } = await toolsOf("normal");
    const description: string = tool("getLocalFalconReport").description;
    expect(description).toContain("`ai_place_id`, and `bps` (Buyer Persuasion Score, from -10 to +10; it can be missing when the score is neutral or was not determined). No `insights` object on AI.");
    expect(description).toContain("`report_key,date,place_id,ai_place_id,platform,keyword,location,arp,atrp,saiv,bps,found_in,unique_competitors,sources,ai_analysis.summary,image,heatmap`");
  });

  test("post fields name what the backend needs", async () => {
    for (const profile of ["normal", "chatgpt"] as const) {
      const client = await connect(profile);
      const posts: any = (await client.listTools()).tools.find(t => t.name === "manageLocalFalconGbpPosts");
      const { topicType, event, offer } = posts.inputSchema.properties;
      expect(topicType.description).toBe(POST_TOPIC_TYPE);
      expect(event.description).toBe(POST_EVENT);
      expect(event.description).toContain("start_date and end_date (required, YYYY-MM-DD)");
      expect(offer.description).toBe(POST_OFFER);
      expect(offer.description).toContain("coupon_code, redeem_online_url, terms_conditions");
      // Both stay free-form objects: any shape accepted before is accepted now.
      for (const field of [event, offer]) expect(typed(field)).toEqual({ type: "object", additionalProperties: {} });
      expect(typed(topicType).enum).toEqual(["STANDARD", "EVENT", "OFFER", "ALERT"]);

      const result: any = await client.callTool({
        name: "manageLocalFalconGbpPosts",
        arguments: { action: "create", placeId: "ChIJ-test-place", summary: "Open late on Friday.", topicType: "OFFER", event: { anything: 1 }, offer: { whatever: "x" } },
      });
      expect(result.isError).toBeUndefined();
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toContain("/gbp/create-post/");
      expect(requests[0].fields["event[anything]"]).toBe("1");
      expect(requests[0].fields["offer[whatever]"]).toBe("x");
      requests.length = 0;
    }
  });

  test("nothing dropped from the scope crept in", async () => {
    for (const profile of ["normal", "chatgpt"] as const) {
      const { tools, tool } = await toolsOf(profile);
      // Titles stay in annotations.title; only the scan report tool has a top-level title, as before.
      expect(tools.filter((t: any) => t.title !== undefined).map(t => t.name)).toEqual(["getLocalFalconReport"]);
      for (const t of tools) expect(typeof (t.name === "getLocalFalconReport" ? (t as any).title : t.annotations?.title), t.name).toBe("string");
      expect(tool("getLocalFalconReport").annotations.title).toBeUndefined();
      for (const name of ["listLocalFalconScanReports", "listLocalFalconTrendReports", "listLocalFalconAutoScans"]) {
        expect(typed(tool(name).inputSchema.properties.platform).enum, name).toContain("grok");
      }
      const expected = profile === "chatgpt" ? TOOL_NAMES.filter(name => !CHATGPT_EXCLUDED.includes(name)) : TOOL_NAMES;
      expect(expected).toHaveLength(profile === "chatgpt" ? 60 : 63);
      expect(tools.map(t => t.name).sort()).toEqual([...expected].sort());
    }
    // The profile tool's description was left alone.
    const { tool } = await toolsOf("normal");
    expect(tool("updateLocalFalconGbpProfile").annotations.title).toBe("Update GBP Profile");
  });

  test("ChatGPT sees five changed tools and no hidden ones", async () => {
    const normal = await toolsOf("normal");
    const chatgpt = await toolsOf("chatgpt");
    for (const name of CHATGPT_EXCLUDED) expect(chatgpt.tool(name)).toBeUndefined();
    for (const name of CHANGED_ON_CHATGPT) {
      const tool = chatgpt.tool(name);
      // Same definition on both profiles: there is one approved text, not a ChatGPT variant.
      expect(tool, name).toEqual(normal.tool(name));
      // Everything ChatGPT reads on these tools: description, title and every field description.
      expect(JSON.stringify(tool), name).not.toMatch(/purchas|upgrade|pricing|checkout|recharge/i);
    }
    expect(chatgpt.tool("listAllLocalFalconLocations").description).toBe(LIST_SAVED);
    expect(chatgpt.tool("searchForLocalFalconBusinessLocation").description).toBe(SEARCH_MAPS);
    expect(chatgpt.tool("searchForLocalFalconBusinessLocation").annotations.title).toBe("Search Google or Apple Maps for a Business");
  });
});

test("the desktop manifest and the README describe the location tools the way the server does", () => {
  const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
  const summary = (name: string) => manifest.tools.find((tool: { name: string }) => tool.name === name).description as string;
  expect(summary("listAllLocalFalconLocations")).toContain("saved in this Local Falcon account");
  expect(summary("getLocalFalconGoogleBusinessLocations")).toContain("not yet saved in this account");
  expect(summary("searchForLocalFalconBusinessLocation")).toContain("not yet saved in this account");
  expect(summary("searchForLocalFalconBusinessLocation")).toContain("Costs exactly 2 existing Local Falcon credits per successful search.");
  expect(summary("listLocalFalconGbpReviews")).toContain("up to 50 per page per location");

  const readme = readFileSync("README.md", "utf8");
  for (const old of [
    "Lists all business locations saved in your account.",
    "Searches Google for business listings to find Place IDs.",
    "Searches for business locations on Google or Apple platforms.",
  ]) expect(readme).not.toContain(old);
  expect(readme).toContain("not saved in your account yet");
});
