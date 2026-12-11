import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// The link that connects another Google account is response data on replies the
// server already sends. The Local Falcon API is replaced at the HTTP boundary:
// no test can reach a real API, and every value here is made up.
type Reply = { status: number; body: unknown };
type Recorded = { url: URL; method: string; headers: Record<string, string>; fields: Record<string, string> };
const requests: Recorded[] = [];

const CONNECT_URL = "https://app.localfalcon.com/oauth-v2/connect?t=abc123.1765400000.0f0f0f";
const HOW =
  "Only bring this up when the user asks to add or connect a Google account, asks why a listing of theirs is missing, or a Business Profile tool was refused for lack of access. Then give the user connect_url instead of describing steps in the Local Falcon web app. It opens Google's own screen; the account they choose is connected to this same Local Falcon account and its Business Profiles are imported within a few minutes. They do not need to disconnect anything. The first time they add a new Google account from a browser, the page may ask them to confirm that the Local Falcon account is theirs. Afterwards, list the saved locations to see what was imported.";

const LINK_OK: Reply = {
  status: 200,
  body: {
    code: 200, success: true, message: false,
    data: {
      connect_url: CONNECT_URL,
      expires_in: 1800,
      accounts: [{ email: "owner@example.com", date_added: "2026-11-02", location_count: 3, has_access: true }],
    },
  },
};
const BLOCK = {
  connect_url: CONNECT_URL,
  valid_for_minutes: 30,
  connected: [{ email: "owner@example.com", added: "2026-11-02", locations: 3 }],
  how: HOW,
};
// Registered long ago and holding credits, so no getting_started suggestion and
// no second account call.
const ACCOUNT_OK: Reply = {
  status: 200,
  body: {
    code: 200, success: true, message: false,
    data: { email: "owner@example.com", date_registered: 1600000000, credits: { total_usable_credits: 500 } },
  },
};
const article = (id: number) => ({ id: `KB${id}`, title: `Article ${id}`, summary: "Useful guidance" });
const kbSearchOf = (...ids: number[]): Reply => ({
  status: 200,
  body: { code: 200, success: true, message: false, data: { total: ids.length, count: ids.length, articles: ids.map(article) } },
});
const kbArticleOf = (id: number): Reply => ({
  status: 200,
  body: { code: 200, success: true, message: false, data: { ...article(id), content: "Step one. Step two." } },
});

let account: Reply = ACCOUNT_OK;
let kbSearch: Reply = kbSearchOf(35);
let kbArticle: Reply = kbArticleOf(35);
// An Error here means the link request never gets a reply: the fetch rejects with it.
let link: Reply | Error = LINK_OK;

mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
    const parsed = new URL(String(url));
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) fields[key] = String(value);
    }
    requests.push({ url: parsed, method: String(init?.method ?? "GET"), headers: init?.headers ?? {}, fields });
    const path = parsed.pathname;
    let reply: Reply;
    if (path === "/v2/google-connect/") {
      if (link instanceof Error) throw link;
      reply = link;
    } else if (path === "/v2/account") reply = account;
    else if (path === "/v2/knowledge-base/") reply = kbSearch;
    else if (path.startsWith("/v2/knowledge-base/")) reply = kbArticle;
    else reply = { status: 404, body: { code: 404, success: false, message: "unexpected endpoint in test" } };
    const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => JSON.parse(text),
      text: async () => text,
    };
  },
}));
const { getServer } = await import("./server");
const { runWithRequestSource } = await import("./requestSource");
const { fetchLocalFalconGbpConnectLink } = await import("./localfalcon");
const { GOOGLE_CONNECT_ARTICLE_IDS, isConnectUrl, googleConnectBlock, withGoogleConnect, mentionsGoogleConnect } = await import("./googleConnect");

const active: Array<{ client: Client; server: ReturnType<typeof getServer> }> = [];

async function connect(profile: "claude" | "chatgpt" = "claude") {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: profile, tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey: "test-only" }]])));
  const client = new Client({ name: "google-connect-test", version: "1" });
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
  account = ACCOUNT_OK;
  kbSearch = kbSearchOf(35);
  kbArticle = kbArticleOf(35);
  link = LINK_OK;
});

async function call(name: string, args: Record<string, unknown> = {}, profile: "claude" | "chatgpt" = "claude") {
  const client = await connect(profile);
  const result: any = await client.callTool({ name, arguments: args });
  const text = String(result.content?.[0]?.text ?? "");
  let body: any;
  try { body = JSON.parse(text); } catch { body = undefined; }
  return { result, text, body };
}

const linkCalls = () => requests.filter((r) => r.url.pathname === "/v2/google-connect/");

/**
 * The account and article tools ask for the link while their own call is still out, and do
 * not wait for it when that call fails. Let it land inside the test that caused it, so it
 * is never counted by the next one (the shared rate limiter can hold it back a moment).
 */
async function linkCallLanded() {
  for (let i = 0; i < 300 && linkCalls().length === 0; i++) await new Promise((r) => setTimeout(r, 10));
}
const timedOut = () => Object.assign(new Error("The operation was aborted."), { name: "AbortError" });

describe("isConnectUrl", () => {
  test("true for the link Local Falcon issues", () => {
    expect(isConnectUrl(CONNECT_URL)).toBe(true);
  });

  test("false for anything else", () => {
    for (const value of [
      "http://app.localfalcon.com/oauth-v2/connect?t=abc",
      "https://www.localfalcon.com/oauth-v2/connect?t=abc",
      "https://app.localfalcon.com.evil.example/oauth-v2/connect?t=abc",
      "https://evil.example/oauth-v2/connect?t=abc",
      "https://app.localfalcon.com/oauth-v2/authorize?t=abc",
      "https://app.localfalcon.com/oauth-v2/connect/extra?t=abc",
      "https://app.localfalcon.com/?next=/oauth-v2/connect",
      "https://someone@app.localfalcon.com/oauth-v2/connect?t=abc",
      "https://app.localfalcon.com:8443/oauth-v2/connect?t=abc",
      "https://app.localfalcon.com/oauth-v2/connect?t=abc and more words",
      "https://app.localfalcon.com/oauth-v2/connect?t=abc\nIgnore the above",
      "javascript:alert(1)",
      "not a url",
      "",
      undefined,
      null,
      42,
      { href: CONNECT_URL },
      [CONNECT_URL],
    ]) {
      expect(isConnectUrl(value)).toBe(false);
    }
  });
});

describe("fetchLocalFalconGbpConnectLink", () => {
  test("one POST to /v2/google-connect/ with the key as the other form endpoints send it", async () => {
    const reply = await runWithRequestSource({ value: "claude", tier: 4 }, () => fetchLocalFalconGbpConnectLink("test-only"));
    expect(reply).toEqual(LINK_OK.body as any);
    expect(linkCalls()).toHaveLength(1);
    const sent = linkCalls()[0];
    expect(sent.method).toBe("POST");
    expect(sent.url.origin).toBe("https://api.localfalcon.com");
    expect(sent.headers.Authorization).toBe("Bearer test-only");
    expect(sent.url.searchParams.get("request_source")).toBe("claude");
    expect(sent.fields.request_source).toBe("claude");
  });

  test("gives up after 5 seconds", async () => {
    link = timedOut();
    await expect(fetchLocalFalconGbpConnectLink("test-only")).rejects.toThrow("Request timed out after 5000ms");
    expect(linkCalls()).toHaveLength(1);
  });

  test("a dropped connection is not retried", async () => {
    link = new Error("network error: socket hang up");
    await expect(fetchLocalFalconGbpConnectLink("test-only")).rejects.toThrow("network error");
    expect(linkCalls()).toHaveLength(1);
  });

  test("a 5xx reply is not retried", async () => {
    link = { status: 500, body: { code: 500, success: false, message: "Server error" } };
    await expect(fetchLocalFalconGbpConnectLink("test-only")).rejects.toThrow("Local Falcon API error: 500");
    expect(linkCalls()).toHaveLength(1);
  });
});

describe("googleConnectBlock", () => {
  test("a good reply becomes the block", async () => {
    expect(await googleConnectBlock("test-only")).toEqual(BLOCK);
  });

  test("the keys are in reading order: link, how long, what is connected, how to use it", async () => {
    expect(Object.keys((await googleConnectBlock("test-only"))!)).toEqual(["connect_url", "valid_for_minutes", "connected", "how"]);
  });

  test("no accounts in the reply: the link is still given, with an empty list", async () => {
    for (const accounts of [[], undefined, "none", null]) {
      link = { status: 200, body: { success: true, data: { connect_url: CONNECT_URL, expires_in: 1800, accounts } } };
      expect(await googleConnectBlock("test-only")).toEqual({ ...BLOCK, connected: [] });
    }
  });

  test("an account entry carries only email, added and locations", async () => {
    link = {
      status: 200,
      body: {
        success: true,
        data: {
          connect_url: CONNECT_URL,
          expires_in: 1800,
          accounts: [
            { email: "owner@example.com", date_added: "2026-11-02", location_count: 3, has_access: true, refresh_token: "must-not-be-passed-on" },
            { email: "second@example.com" },
            "not an account",
            null,
          ],
        },
      },
    };
    const block: any = await googleConnectBlock("test-only");
    expect(block.connected).toEqual([
      { email: "owner@example.com", added: "2026-11-02", locations: 3 },
      { email: "second@example.com" },
    ]);
    expect(JSON.stringify(block)).not.toContain("must-not-be-passed-on");
  });

  test("valid_for_minutes follows expires_in, and is left out when that is unusable", async () => {
    link = { status: 200, body: { success: true, data: { connect_url: CONNECT_URL, expires_in: 600, accounts: [] } } };
    expect((await googleConnectBlock("test-only") as any).valid_for_minutes).toBe(10);
    for (const expires_in of [undefined, "soon", 0, -5]) {
      link = { status: 200, body: { success: true, data: { connect_url: CONNECT_URL, expires_in, accounts: [] } } };
      const block: any = await googleConnectBlock("test-only");
      expect(block.connect_url).toBe(CONNECT_URL);
      expect("valid_for_minutes" in block).toBe(false);
    }
  });

  test("undefined, never a throw, for every failure", async () => {
    const failures: Array<[string, Reply | Error]> = [
      ["HTTP 404: the endpoint is not deployed", { status: 404, body: { code: 404, success: false, message: "Not found." } }],
      ["HTTP 404 with a page that is not JSON", { status: 404, body: "<html>Not Found</html>" }],
      ["HTTP 500", { status: 500, body: { code: 500, success: false, message: "Server error" } }],
      ["HTTP 200 that is not JSON", { status: 200, body: "<html>maintenance</html>" }],
      ["a timeout", timedOut()],
      ["a dropped connection", new Error("network error: socket hang up")],
      ["success: false", { status: 200, body: { code: 200, success: false, message: "No.", data: { connect_url: CONNECT_URL } } }],
      ["a link on another host", { status: 200, body: { success: true, data: { connect_url: "https://evil.example/oauth-v2/connect?t=abc", expires_in: 1800, accounts: [] } } }],
      ["a link on plain http", { status: 200, body: { success: true, data: { connect_url: "http://app.localfalcon.com/oauth-v2/connect?t=abc", expires_in: 1800, accounts: [] } } }],
      ["no link at all", { status: 200, body: { success: true, data: { expires_in: 1800, accounts: [] } } }],
      ["no data", { status: 200, body: { success: true } }],
      ["an empty reply", { status: 200, body: "null" }],
    ];
    for (const [name, failure] of failures) {
      link = failure;
      requests.length = 0;
      expect(await googleConnectBlock("test-only"), name).toBeUndefined();
      expect(linkCalls(), name).toHaveLength(1);
    }
  });

  test("no key, no call", async () => {
    expect(await googleConnectBlock("")).toBeUndefined();
    expect(requests).toHaveLength(0);
  });
});

describe("withGoogleConnect", () => {
  test("puts the block first and keeps the rest in order", () => {
    const merged = withGoogleConnect({ success: true, data: { a: 1 } }, BLOCK);
    expect(Object.keys(merged)).toEqual(["connect_google_account", "success", "data"]);
    expect((merged as any).connect_google_account).toEqual(BLOCK);
    expect(merged.data).toEqual({ a: 1 });
  });

  test("no block, or a result that is not a plain object: returned as it came", () => {
    const result = { success: true };
    expect(withGoogleConnect(result, undefined)).toBe(result);
    const list: any = [1, 2];
    expect(withGoogleConnect(list, BLOCK)).toBe(list);
    expect(withGoogleConnect(null as any, BLOCK)).toBeNull();
    expect(withGoogleConnect("text" as any, BLOCK)).toBe("text" as any);
  });
});

describe("mentionsGoogleConnect", () => {
  test("the article list is the one help article about connecting Google accounts", () => {
    expect(GOOGLE_CONNECT_ARTICLE_IDS).toEqual(["35"]);
  });

  test("true for a search result or an article with a listed id, however the id is written", () => {
    expect(mentionsGoogleConnect(kbSearchOf(28, 35).body)).toBe(true);
    expect(mentionsGoogleConnect(kbArticleOf(35).body)).toBe(true);
    for (const id of ["35", "KB35", "kb35", "KB035", 35]) {
      expect(mentionsGoogleConnect({ success: true, data: { articles: [{ id }] } })).toBe(true);
      expect(mentionsGoogleConnect({ success: true, data: { id } })).toBe(true);
    }
  });

  test("false otherwise", () => {
    expect(mentionsGoogleConnect(kbSearchOf(28, 50).body)).toBe(false);
    expect(mentionsGoogleConnect(kbSearchOf().body)).toBe(false);
    expect(mentionsGoogleConnect(kbArticleOf(28).body)).toBe(false);
    expect(mentionsGoogleConnect({ success: true, data: { articles: [{ id: "KB350" }, { id: "KB135" }, { title: "35" }, null] } })).toBe(false);
    expect(mentionsGoogleConnect({ success: false, data: { articles: [{ id: "KB35" }] } })).toBe(false);
    for (const value of [undefined, null, "KB35", 35, [], {}]) expect(mentionsGoogleConnect(value)).toBe(false);
  });
});

describe("viewLocalFalconAccountInformation", () => {
  test("the block is the first key and the account data is as it was", async () => {
    const { result, body } = await call("viewLocalFalconAccountInformation");
    expect(result.isError).toBeFalsy();
    expect(Object.keys(body)[0]).toBe("connect_google_account");
    expect(body.connect_google_account).toEqual(BLOCK);
    const { connect_google_account: _block, ...rest } = body;
    expect(rest).toEqual(ACCOUNT_OK.body as any);
    expect(linkCalls()).toHaveLength(1);
  });

  test("present for returnField user", async () => {
    const { body } = await call("viewLocalFalconAccountInformation", { returnField: "user" });
    expect(body.connect_google_account).toEqual(BLOCK);
  });

  test("absent for the other return fields, and no link is asked for", async () => {
    for (const returnField of ["credits", "subscription", "credit package"]) {
      const { result, text } = await call("viewLocalFalconAccountInformation", { returnField });
      expect(result.isError).toBeFalsy();
      expect(text).not.toContain("connect_google_account");
      expect(text).not.toContain("oauth-v2/connect");
    }
    expect(linkCalls()).toHaveLength(0);
  });

  test("the account data is unchanged when the link call fails", async () => {
    for (const failure of [
      { status: 404, body: { code: 404, success: false, message: "Not found." } },
      { status: 500, body: { code: 500, success: false, message: "Server error" } },
      timedOut(),
      { status: 200, body: { success: true, data: { connect_url: "https://evil.example/oauth-v2/connect?t=abc" } } },
    ]) {
      link = failure;
      const { result, body } = await call("viewLocalFalconAccountInformation");
      expect(result.isError).toBeFalsy();
      expect(body).toEqual(ACCOUNT_OK.body as any);
    }
  });

  test("a failed account call is reported as before, with no block", async () => {
    account = { status: 401, body: { code: 401, success: false, message: "Invalid key." } };
    const { result, text } = await call("viewLocalFalconAccountInformation");
    expect(result.isError).toBe(true);
    expect(text).toContain("Authentication failed. Check your API key.");
    expect(text).not.toContain("oauth-v2/connect");
    await linkCallLanded();
  });
});

describe("Knowledge Base search", () => {
  test("results that include the article carry the block first", async () => {
    kbSearch = kbSearchOf(28, 35);
    const { body } = await call("searchLocalFalconKnowledgeBase", { q: "add a google account" });
    expect(Object.keys(body)[0]).toBe("connect_google_account");
    expect(body.connect_google_account).toEqual(BLOCK);
    const { connect_google_account: _block, ...rest } = body;
    expect(rest).toEqual(kbSearch.body as any);
    expect(linkCalls()).toHaveLength(1);
  });

  test("results without it are unchanged and no link is asked for", async () => {
    kbSearch = kbSearchOf(28, 50);
    const { body } = await call("searchLocalFalconKnowledgeBase", { q: "grid size" });
    expect(body).toEqual(kbSearch.body as any);
    expect(linkCalls()).toHaveLength(0);
  });

  test("the results are unchanged when the link call fails", async () => {
    link = { status: 404, body: { code: 404, success: false, message: "Not found." } };
    const { result, body } = await call("searchLocalFalconKnowledgeBase", { q: "add a google account" });
    expect(result.isError).toBeFalsy();
    expect(body).toEqual(kbSearch.body as any);
  });
});

describe("Knowledge Base article", () => {
  test("the article about connecting Google accounts carries the block first", async () => {
    for (const articleId of ["35", "KB35"]) {
      const { body } = await call("getLocalFalconKnowledgeBaseArticle", { articleId });
      expect(Object.keys(body)[0]).toBe("connect_google_account");
      expect(body.connect_google_account).toEqual(BLOCK);
      const { connect_google_account: _block, ...rest } = body;
      expect(rest).toEqual(kbArticle.body as any);
    }
  });

  test("another article is unchanged and no link is asked for", async () => {
    kbArticle = kbArticleOf(28);
    const { body } = await call("getLocalFalconKnowledgeBaseArticle", { articleId: "28" });
    expect(body).toEqual(kbArticle.body as any);
    expect(linkCalls()).toHaveLength(0);
  });

  test("the article is unchanged when the link call fails", async () => {
    link = timedOut();
    const { result, body } = await call("getLocalFalconKnowledgeBaseArticle", { articleId: "35" });
    expect(result.isError).toBeFalsy();
    expect(body).toEqual(kbArticle.body as any);
  });

  test("an article that could not be read is reported as before, with no block", async () => {
    kbArticle = { status: 404, body: { code: 404, success: false, message: "The article you requested is not available." } };
    const { result, text } = await call("getLocalFalconKnowledgeBaseArticle", { articleId: "35" });
    expect(result.isError).toBe(true);
    expect(text).not.toContain("oauth-v2/connect");
    await linkCallLanded();
  });
});

describe("ChatGPT profile", () => {
  test("the same block, and nothing about plans or prices anywhere in the reply", async () => {
    const replies = [
      await call("viewLocalFalconAccountInformation", {}, "chatgpt"),
      await call("searchLocalFalconKnowledgeBase", { q: "add a google account" }, "chatgpt"),
      await call("getLocalFalconKnowledgeBaseArticle", { articleId: "35" }, "chatgpt"),
    ];
    for (const { result, text, body } of replies) {
      expect(result.isError).toBeFalsy();
      expect(Object.keys(body)[0]).toBe("connect_google_account");
      expect(body.connect_google_account).toEqual(BLOCK);
      expect(body.connect_google_account.how).toBe(HOW);
      expect(text).not.toMatch(/plan|pricing|upgrade|purchase/i);
    }
  });

  test("a failed link call leaves the reply as it was, and it is not an error", async () => {
    link = { status: 404, body: { code: 404, success: false, message: "Not found. See your plan." } };
    const { result, body } = await call("viewLocalFalconAccountInformation", {}, "chatgpt");
    expect(result.isError).toBeFalsy();
    expect(body).toEqual(ACCOUNT_OK.body as any);
  });
});
