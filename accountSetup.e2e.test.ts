import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// End to end through the real location list and account tools, with the Local
// Falcon API replaced at the HTTP boundary. No test can reach a real API.
type Reply = { status: number; body: unknown } | "hang";
const ok = (data: unknown): Reply => ({ status: 200, body: { code: 200, success: true, message: false, data } });

const CONNECT_URL = "https://app.localfalcon.com/oauth-v2/connect?t=abc123.1765400000.0f0f0f";
const EMPTY_LIST = ok({ total: 0, count: 0, next_token: false, locations: [] });
const listOf = (total: number) => ok({ total, count: 1, next_token: false, locations: [{ place_id: "ChIJ-test", name: "Test Cafe" }] });
const googleWith = (...accounts: unknown[]) => ok({ connect_url: CONNECT_URL, expires_in: 1800, accounts });
const OWNER = { email: "owner@example.com", date_added: "2026-12-01", location_count: 3 };
// Registered long ago and with no plan or credits: no getting_started suggestion.
const ACCOUNT = ok({ email: "owner@example.com", date_registered: 1600000000, package: [], credits: { total_usable_credits: 0 } });

const NOW_S = Math.floor(Date.now() / 1000);
// Registered minutes ago, with credits and no scans: gets the getting_started suggestion.
const NEW_ACCOUNT = ok({ email: "new@example.com", date_registered: NOW_S - 600, package: [], credits: { credit_package_total: 0, total_usable_credits: 174 } });
const NO_SCANS = ok({ total: 0, count: 0, reports: [] });

let account: Reply = ACCOUNT;
let googleDelayMs = 0;
let locations: Reply = EMPTY_LIST;
// Set, a list narrowed by a query, a filter or a page token gets this instead.
let narrowed: Reply | undefined;
let google: Reply = googleWith();
const paths: string[] = [];

mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { signal?: any; body?: unknown }) => {
    const path = new URL(String(url)).pathname;
    paths.push(path);
    const isNarrowed = init?.body instanceof FormData && ["query", "gbp_linked", "next_token"].some((field) => (init.body as FormData).has(field));
    const reply = path === "/v1/locations/" ? (isNarrowed && narrowed ? narrowed : locations) : path === "/v2/google-connect/" ? google : path.startsWith("/v1/reports") ? NO_SCANS : account;
    if (path === "/v2/google-connect/" && googleDelayMs) await new Promise((resolve) => setTimeout(resolve, googleDelayMs));
    if (reply === "hang") {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      });
    }
    const text = JSON.stringify(reply.body);
    return { ok: reply.status < 300, status: reply.status, json: async () => JSON.parse(text), text: async () => text };
  },
}));
const { getServer } = await import("./server");
const { runWithRequestSource } = await import("./requestSource");
const { resetSetupCache } = await import("./accountSetup");
const { resetStarterCache } = await import("./starterCampaign");

const open: Array<{ client: Client; server: ReturnType<typeof getServer> }> = [];
async function connect(profile: "claude" | "chatgpt" = "claude") {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: profile, tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey: "test-only" }]])));
  const client = new Client({ name: "account-setup-test", version: "1" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  await client.connect(c);
  open.push({ client, server });
  return client;
}
async function call(name: string, args: Record<string, unknown> = {}, profile: "claude" | "chatgpt" = "claude") {
  const result: any = await (await connect(profile)).callTool({ name, arguments: args });
  expect(result.isError).toBeFalsy();
  return JSON.parse(result.content[0].text);
}
const LIST = "listAllLocalFalconLocations";
const INFO = "viewLocalFalconAccountInformation";

afterEach(async () => {
  for (const { client, server } of open.splice(0)) {
    await client.close();
    await server.close();
  }
  paths.length = 0;
  locations = EMPTY_LIST;
  narrowed = undefined;
  google = googleWith();
  account = ACCOUNT;
  googleDelayMs = 0;
  resetSetupCache();
  resetStarterCache();
});

describe("listAllLocalFalconLocations", () => {
  test("empty account: the summary comes first and the list itself is unchanged", async () => {
    const body = await call(LIST);
    expect(Object.keys(body)[0]).toBe("account_setup");
    expect(body.account_setup.state).toBe("nothing_connected");
    expect(body.account_setup.connect_url).toBe(CONNECT_URL);
    const { account_setup, ...rest } = body;
    expect(rest).toEqual((EMPTY_LIST as any).body);
    expect(paths).toEqual(["/v1/locations/", "/v2/google-connect/"]);
  });

  test("an empty list without a total counts as empty; one with neither does not", async () => {
    locations = ok({ locations: [] });
    expect((await call(LIST)).account_setup.state).toBe("nothing_connected");
    locations = ok({});
    expect(await call(LIST)).not.toHaveProperty("account_setup");
  });

  for (const args of [{ query: "cafe" }, { gbpLinked: true }]) {
    const by = Object.keys(args)[0];
    test(`a list narrowed by ${by} that finds nothing, on an account with locations, is not an empty account`, async () => {
      narrowed = EMPTY_LIST;
      locations = listOf(3);
      expect(await call(LIST, args)).toEqual((EMPTY_LIST as any).body);
      // One check of the whole account, and no Google lookup.
      expect(paths).toEqual(["/v1/locations/", "/v1/locations/"]);
      // It is remembered, so the next miss costs nothing extra.
      paths.length = 0;
      expect(await call(LIST, args)).toEqual((EMPTY_LIST as any).body);
      expect(paths).toEqual(["/v1/locations/"]);
    });

    test(`a list narrowed by ${by} that finds nothing, on an account with no locations, gets the summary`, async () => {
      google = googleWith({ email: "owner@example.com", location_count: 0 });
      const { account_setup, ...rest } = await call(LIST, args);
      expect(account_setup.state).toBe("google_without_profiles");
      expect(rest).toEqual((EMPTY_LIST as any).body);
    });
  }

  test("a later page that is empty is left alone", async () => {
    expect(await call(LIST, { nextToken: "abc" })).toEqual((EMPTY_LIST as any).body);
    expect(await call(LIST, { query: "cafe", nextToken: "abc" })).toEqual((EMPTY_LIST as any).body);
    expect(paths).toEqual(["/v1/locations/", "/v1/locations/"]);
  });

  test("a narrowed list with rows costs no extra call", async () => {
    narrowed = listOf(1);
    expect(await call(LIST, { query: "cafe" })).toEqual((narrowed as any).body);
    expect(paths).toEqual(["/v1/locations/"]);
  });

  test("the check of the whole account fails: today's reply", async () => {
    narrowed = EMPTY_LIST;
    locations = { status: 403, body: { code: 403, success: false } };
    expect(await call(LIST, { query: "cafe" })).toEqual((EMPTY_LIST as any).body);
  });

  test("the check of the whole account hangs: today's reply, after about 5 seconds", async () => {
    narrowed = EMPTY_LIST;
    locations = "hang";
    const started = Date.now();
    expect(await call(LIST, { query: "cafe" })).toEqual((EMPTY_LIST as any).body);
    expect(Date.now() - started).toBeLessThan(6500);
  }, 10000);

  test("a list with rows costs no extra call", async () => {
    locations = listOf(3);
    expect(await call(LIST)).toEqual((locations as any).body);
    expect(paths).toEqual(["/v1/locations/"]);
  });

  test("the Google lookup fails, or answers without a usable link: today's reply", async () => {
    for (const reply of [{ status: 500, body: { success: false } }, ok({ connect_url: "https://example.com/x", accounts: [] })]) {
      google = reply;
      expect(await call(LIST)).toEqual((EMPTY_LIST as any).body);
    }
  });

  test("the Google lookup hangs: today's reply, after about 5 seconds", async () => {
    google = "hang";
    const started = Date.now();
    expect(await call(LIST)).toEqual((EMPTY_LIST as any).body);
    expect(Date.now() - started).toBeLessThan(6500);
  }, 10000);
});

describe("viewLocalFalconAccountInformation", () => {
  test("no saved locations: the summary is the only next step offered", async () => {
    // connect_google_account says to wait until the user asks, and getting_started
    // suggests a campaign: both would contradict "start with connect_url".
    account = NEW_ACCOUNT;
    const body = await call(INFO);
    expect(Object.keys(body)[0]).toBe("account_setup");
    expect(body.account_setup.state).toBe("nothing_connected");
    expect(body.account_setup.connect_url).toBe(CONNECT_URL);
    expect(body).not.toHaveProperty("connect_google_account");
    expect(body).not.toHaveProperty("getting_started");
    expect(body.data.email).toBe("new@example.com");
    expect(paths.filter((p) => p === "/v2/google-connect/")).toHaveLength(1);
  });

  test("saved locations and no Google account: the summary, then the blocks as before", async () => {
    account = NEW_ACCOUNT;
    locations = listOf(3);
    const body = await call(INFO);
    expect(Object.keys(body).slice(0, 2)).toEqual(["account_setup", "connect_google_account"]);
    expect(body.account_setup.state).toBe("no_google");
    expect(body.getting_started.credits).toContain("174 credits");
  });

  test("a slow Google lookup and a hanging location lookup share one 5 second wait", async () => {
    googleDelayMs = 3000;
    locations = "hang";
    const started = Date.now();
    const body = await call(INFO);
    expect(body).not.toHaveProperty("account_setup");
    expect(body.connect_google_account.connect_url).toBe(CONNECT_URL);
    expect(Date.now() - started).toBeLessThan(6500);
  }, 12000);

  test("set up: no summary, and no location lookup on the next call", async () => {
    locations = listOf(3);
    google = googleWith(OWNER);
    expect(await call(INFO)).not.toHaveProperty("account_setup");
    expect(paths).toContain("/v1/locations/");
    paths.length = 0;
    const second = await call(INFO);
    expect(second).not.toHaveProperty("account_setup");
    expect(second.connect_google_account.connect_url).toBe(CONNECT_URL);
    expect(paths).not.toContain("/v1/locations/");
  });

  test("an account that is not set up is looked at again next time", async () => {
    locations = listOf(3);
    expect((await call(INFO)).account_setup.state).toBe("no_google");
    google = googleWith(OWNER);
    expect(await call(INFO)).not.toHaveProperty("account_setup");
  });

  test("the other return fields ask for nothing extra", async () => {
    for (const returnField of ["subscription", "credit package", "credits"]) {
      expect(await call(INFO, { returnField })).not.toHaveProperty("account_setup");
    }
    expect(paths.every((p) => p === "/v2/account")).toBe(true);
  });

  test("the location lookup fails or hangs: the reply goes out without the summary", async () => {
    for (const reply of [{ status: 403, body: { code: 403, success: false } }, "hang"] as Reply[]) {
      locations = reply;
      const started = Date.now();
      const body = await call(INFO);
      expect(body).not.toHaveProperty("account_setup");
      expect(body.connect_google_account.connect_url).toBe(CONNECT_URL);
      expect(Date.now() - started).toBeLessThan(6500);
    }
  }, 15000);
});

describe("ChatGPT profile", () => {
  test("an empty free account gets the summary, with nothing about plans or purchases", async () => {
    for (const name of [LIST, INFO]) {
      const { account_setup } = await call(name, {}, "chatgpt");
      expect(account_setup.state).toBe("nothing_connected");
      expect(JSON.stringify(account_setup)).not.toMatch(/pricing|purchase|buy|upgrade|recharge/i);
    }
  });
});

describe("the set-up cache", () => {
  test("lasts an hour per key", async () => {
    const { setupForAccount } = await import("./accountSetup");
    const connected = { connectUrl: CONNECT_URL, accounts: [{ email: "owner@example.com", locations: 3 }] };
    locations = listOf(3);
    const now = 1_800_000_000_000;
    const lookups = async (key: string, at: number) => {
      paths.length = 0;
      expect(await setupForAccount(key, Promise.resolve(connected), at)).toBeUndefined();
      return paths.length;
    };
    expect(await lookups("key-a", now)).toBe(1);
    expect(await lookups("key-a", now + 59 * 60_000)).toBe(0);
    expect(await lookups("key-b", now)).toBe(1);
    expect(await lookups("key-a", now + 61 * 60_000)).toBe(1);
  });
});
