import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { createServer, get, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";

// Requests go to the fake sign-in server on this machine, or nowhere.
const realFetch = globalThis.fetch;
mock.module("node-fetch", () => ({
  default: async (url: unknown, init: RequestInit) => {
    if (!String(url).startsWith("http://127.0.0.1:")) throw new Error("unexpected request");
    return realFetch(String(url), init);
  },
}));
const { browserCommand, browserLogin, launch } = await import("./browserLogin.js");
const { testIo } = await import("./testIo.js");

const KEY = "test-only-key";
const CODE = "test-only-code";
const REFRESH = "test-only-refresh";
const GRANTED = { access_token: KEY, token_type: "Bearer", expires_in: 86400, refresh_token: REFRESH, scope: "api offline_access" };

let fake: Server;
let server: string;
let tokenReply: { status: number; body: string; location?: string; hold?: boolean };
let requests: { method?: string; url?: string; type?: string; form: URLSearchParams }[];

beforeAll(async () => {
  fake = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, url: req.url, type: req.headers["content-type"], form: new URLSearchParams(body) });
    if (tokenReply.hold) return;
    res.writeHead(tokenReply.status, tokenReply.location ? { location: tokenReply.location } : {}).end(tokenReply.body);
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  server = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
});
afterAll(() => {
  fake.closeAllConnections();
  fake.close();
});
beforeEach(() => {
  requests = [];
  tokenReply = { status: 200, body: JSON.stringify(GRANTED) };
});

/** What a browser gets from an address on this machine. */
function visit(url: string, headers: Record<string, string> = {}): Promise<{ status?: number; body: string }> {
  return new Promise((resolve, reject) => {
    get(url, { agent: false, headers }, async (res) => {
      let body = "";
      for await (const chunk of res) body += chunk;
      resolve({ status: res.statusCode, body });
    }).on("error", reject);
  });
}

function accepts(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(Number(new URL(url).port), "127.0.0.1");
    socket.on("connect", () => { socket.destroy(); resolve(true); });
    socket.on("error", () => resolve(false));
  });
}

/** Starts a sign-in and stops where the browser would open. Its time limits come due only with `expire`. */
async function start(settings: { opens?: boolean } = {}) {
  const limits: { ms: number; fn: () => void; cancelled: boolean }[] = [];
  const { io, written } = testIo({
    after: (ms, fn) => {
      const limit = { ms, fn, cancelled: false };
      limits.push(limit);
      return () => { limit.cancelled = true; };
    },
  });
  let opened!: (url: URL) => void;
  const link = new Promise<URL>((resolve) => { opened = resolve; });
  const open = async (url: string) => {
    opened(new URL(url));
    return settings.opens ?? true;
  };
  const outcome = browserLogin(io, open, server).then(
    (key) => ({ key, error: undefined }),
    (error) => ({ key: undefined, error }),
  );
  const url = await link;
  const callback = (query: Record<string, string>) => `${url.searchParams.get("redirect_uri")}?${new URLSearchParams(query)}`;
  return { url, state: url.searchParams.get("state")!, callback, outcome, written, limits, expire: () => limits.at(-1)!.fn() };
}

function expectNoSecrets(text: string) {
  for (const secret of [KEY, CODE, REFRESH, ...requests.map((r) => r.form.get("code_verifier")!)]) {
    expect(text.includes(secret)).toBe(false);
  }
}

describe("browser sign-in", () => {
  test("asks for a code with a challenge and exchanges it for the key", async () => {
    const s = await start();
    expect(s.url.origin).toBe(server);
    expect(s.url.pathname).toBe("/oauth/authorize");
    const sent = Object.fromEntries(s.url.searchParams);
    expect(sent).toMatchObject({
      response_type: "code",
      client_id: "localfalcon-cli",
      code_challenge_method: "S256",
      scope: "api offline_access",
    });
    expect(sent.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(sent.state.length).toBeGreaterThanOrEqual(32);

    const page = await visit(s.callback({ code: CODE, state: s.state }));
    expect(page.status).toBe(200);
    expect(await s.outcome).toEqual({ key: KEY, error: undefined });

    expect(requests).toHaveLength(1);
    const { method, url, type, form } = requests[0];
    expect([method, url]).toEqual(["POST", "/oauth/token"]);
    expect(type).toStartWith("application/x-www-form-urlencoded");
    const { code_verifier, ...rest } = Object.fromEntries(form);
    expect(rest).toEqual({
      grant_type: "authorization_code",
      code: CODE,
      redirect_uri: sent.redirect_uri,
      client_id: "localfalcon-cli",
    });
    expect(createHash("sha256").update(code_verifier).digest("base64url")).toBe(sent.code_challenge);

    expect(await accepts(sent.redirect_uri)).toBe(false);
    expectNoSecrets(page.body);
    expectNoSecrets(s.written.stderr);
    expect(s.written.stdout).toBe("");
    expect(s.written.stderr).toContain(s.url.href);
  });

  test("each sign-in has its own state and challenge", async () => {
    const [a, b] = await Promise.all([start(), start()]);
    expect(a.state).not.toBe(b.state);
    expect(a.url.searchParams.get("code_challenge")).not.toBe(b.url.searchParams.get("code_challenge"));
    for (const s of [a, b]) s.expire();
    await Promise.all([a.outcome, b.outcome]);
  });

  test.each([
    ["a wrong state", (s: string) => ({ code: CODE, state: `${s}x` })],
    ["no state", () => ({ code: CODE })],
    ["an error with a wrong state", () => ({ error: "access_denied", state: "x" })],
  ])("%s is refused and the real reply still works", async (_name, query) => {
    const s = await start();
    expect((await visit(s.callback(query(s.state) as Record<string, string>))).status).toBe(400);
    expect(requests).toEqual([]);
    await visit(s.callback({ code: CODE, state: s.state }));
    expect((await s.outcome).key).toBe(KEY);
  });

  test.each([
    ["another host", { Host: "evil.example" }],
    ["another host on the same port", { Host: "evil.example:PORT" }],
    ["localhost", { Host: "localhost:PORT" }],
    ["the address without its port", { Host: "127.0.0.1" }],
    ["an image on a page", { "Sec-Fetch-Dest": "image" }],
    ["a frame on a page", { "Sec-Fetch-Dest": "iframe" }],
    ["a script's request", { "Sec-Fetch-Dest": "empty" }],
  ])("a request from %s cannot end the sign-in", async (_name, headers) => {
    const s = await start();
    const { port } = new URL(s.callback({}));
    const sent = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v.replace("PORT", port)]));
    for (const query of [{ error: "x" }, { code: CODE, state: s.state }]) {
      expect((await visit(s.callback(query as Record<string, string>), sent)).status).toBe(403);
    }
    expect(requests).toEqual([]);
    await visit(s.callback({ code: CODE, state: s.state }), { "Sec-Fetch-Dest": "document" });
    expect((await s.outcome).key).toBe(KEY);
  });

  test("other addresses are not found and do not end the wait", async () => {
    const s = await start();
    const origin = new URL(s.callback({})).origin;
    for (const path of ["/favicon.ico", "//", "/callback/x"]) expect((await visit(origin + path)).status).toBe(404);
    await visit(s.callback({ code: CODE, state: s.state }));
    expect((await s.outcome).key).toBe(KEY);
  });

  // The sign-in server leaves the state out when it passes on a refusal.
  test.each([[true], [false]])("a refusal exits 3 (with state: %p)", async (withState) => {
    const s = await start();
    const page = await visit(s.callback({ error: "access_denied", ...(withState && { state: s.state }) }));
    expect(page.body).toContain("not approved");
    expect((await s.outcome).error).toMatchObject({ exit: 3, message: "Sign-in was not approved." });
    expect(requests).toEqual([]);
    expect(await accepts(s.callback({}))).toBe(false);
  });

  test("another error exits 3 without repeating its text", async () => {
    const s = await start();
    const page = await visit(s.callback({ error: "<b>odd", error_description: "<b>words", state: s.state }));
    const { error } = await s.outcome;
    expect(error.exit).toBe(3);
    expect(error.message + page.body).not.toMatch(/odd|words/);
  });

  test("no reply in five minutes exits 3 and closes the listener", async () => {
    const s = await start();
    expect(s.limits.map(({ ms }) => ms)).toEqual([300_000]);
    s.expire();
    expect((await s.outcome).error).toMatchObject({ exit: 3 });
    expect(await accepts(s.callback({}))).toBe(false);
  });

  test("an exchange that takes 30 seconds exits 1", async () => {
    tokenReply.hold = true;
    const s = await start();
    await visit(s.callback({ code: CODE, state: s.state }));
    while (!requests.length) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(s.limits.map(({ ms, cancelled }) => [ms, cancelled])).toEqual([[300_000, true], [30_000, false]]);
    s.expire();
    expect((await s.outcome).error).toMatchObject({ exit: 1 });
  });

  test("Ctrl-C while waiting exits 4 and closes the listener", async () => {
    const before = process.listenerCount("SIGINT");
    const s = await start();
    process.emit("SIGINT");
    expect((await s.outcome).error).toMatchObject({ exit: 4 });
    expect(await accepts(s.callback({}))).toBe(false);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  test("Ctrl-C during the exchange exits 4", async () => {
    tokenReply.hold = true;
    const s = await start();
    await visit(s.callback({ code: CODE, state: s.state }));
    while (!requests.length) await new Promise((resolve) => setTimeout(resolve, 5));
    process.emit("SIGINT");
    expect((await s.outcome).error).toMatchObject({ exit: 4 });
  });

  test("a browser that does not open leaves the link and keeps waiting", async () => {
    const s = await start({ opens: false });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(s.written.stderr).toContain(s.url.href);
    expect(s.written.stderr).toContain("could not be opened");
    await visit(s.callback({ code: CODE, state: s.state }));
    expect((await s.outcome).key).toBe(KEY);
  });

  test.each([
    ["a refused code", { status: 400, body: `{"error":"invalid_grant","error_description":"${KEY}"}` }, 3],
    ["a server problem", { status: 500, body: KEY }, 1],
    ["too many requests", { status: 429, body: KEY }, 1],
    ["a redirect", { status: 307, body: KEY, location: "/elsewhere" }, 1],
    ["a reply that is not JSON", { status: 200, body: `<html>${KEY}` }, 1],
    ["a reply without a key", { status: 200, body: `{"refresh_token":"${REFRESH}"}` }, 1],
    ["a key that is not one line of text", { status: 200, body: JSON.stringify({ access_token: `${KEY}\nx` }) }, 1],
  ])("%s ends the sign-in without showing the reply", async (_name, reply, exit) => {
    tokenReply = reply;
    const s = await start();
    await visit(s.callback({ code: CODE, state: s.state }));
    const { error } = await s.outcome;
    expect(error.exit).toBe(exit);
    expectNoSecrets(error.message + s.written.stderr);
    expect(requests).toHaveLength(1);
  });
});

describe("opening the browser", () => {
  const url = "https://example.com/a?b=1&c=2";

  test.each([
    ["darwin", "open", [url]],
    ["linux", "xdg-open", [url]],
    ["win32", "D:\\Win\\System32\\rundll32.exe", ["url.dll,FileProtocolHandler", url]],
  ] as const)("%s passes the address as one argument", (platform, file, args) => {
    expect(browserCommand(platform, url, { SystemRoot: "D:\\Win" })).toEqual({ file, args: [...args] });
  });

  test("a program that does not exist is reported as not opened", async () => {
    expect(await launch("localfalcon-no-such-program", [])).toBe(false);
  });
});
