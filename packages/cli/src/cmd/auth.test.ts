import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noWaiting } from "../testClock.js";

// External I/O is replaced at the HTTP boundary: no test can reach the live API.
const requests: { url: string; authorization?: string }[] = [];
let reply: { status: number; body: unknown };
let onRequest: (() => void | Promise<void>) | undefined;
mock.module("node-fetch", () => ({
  default: async (url: unknown, init: { headers?: Record<string, string> }) => {
    requests.push({ url: String(url), authorization: init.headers?.Authorization });
    await onRequest?.();
    return { ok: reply.status < 300, status: reply.status, text: async () => JSON.stringify(reply.body) };
  },
}));
const { commands, run } = await import("../commands.js");
const { login } = await import("./auth.js");
const { CliError } = await import("../errors.js");
const { testIo } = await import("../testIo.js");

const KEY = "test-only-key";
const ACCOUNT = {
  code: 200,
  success: true,
  data: { email: "owner@example.com", package: { name: "Starter", price: "$1" }, credits: { total_usable_credits: 174 } },
};
const REFUSED = { status: 401, body: { code: 401, success: false, message: "The key is not valid." } };
const TERMINAL = { stdinTty: true, stdoutTty: true, stderrTty: true };

beforeAll(noWaiting.begin);
afterAll(noWaiting.end);

let home: string;
let file: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "localfalcon-home-"));
  file = join(home, ".localfalcon", "config.json");
  requests.length = 0;
  onRequest = undefined;
  reply = { status: 200, body: ACCOUNT };
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

async function call(argv: string[], over: Parameters<typeof testIo>[0] = {}, table = commands) {
  const { io, written } = testIo({ home, ...over });
  const code = await run(argv, io, table);
  expect((written.stdout + written.stderr).includes(KEY)).toBe(false);
  return { code, ...written };
}

function store(key = KEY) {
  mkdirSync(join(home, ".localfalcon"));
  writeFileSync(file, JSON.stringify({ apiKey: key }));
}
const stored = () => JSON.parse(readFileSync(file, "utf8"));

describe("auth login --key", () => {
  test("reads a hidden answer in a terminal, checks it and saves it", async () => {
    const asked: unknown[] = [];
    const r = await call(["auth", "login", "--key"], {
      ...TERMINAL,
      ask: async (_question, hidden) => { asked.push(hidden); return KEY; },
    });
    expect(r.code).toBe(0);
    expect(asked).toEqual([true]);
    expect(stored()).toEqual({ apiKey: KEY });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain("/v2/account");
    expect(requests[0].authorization).toBe(`Bearer ${KEY}`);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("owner@example.com");
    expect(r.stderr).toContain(file);
    expect(r.stderr).toContain("AI agents");
  });

  test("reads stdin when that is not a terminal, and trims it", async () => {
    const r = await call(["auth", "login", "--key"], { readStdin: async () => ` ${KEY}\n`, env: { CI: "true" } });
    expect(r.code).toBe(0);
    expect(stored()).toEqual({ apiKey: KEY });
  });

  test.each([[`${KEY}\ncd`], [""], [" \n"]])("%# input that is not a key exits 2 and sends nothing", async (input) => {
    const r = await call(["auth", "login", "--key"], { readStdin: async () => input });
    expect(r.code).toBe(2);
    expect(requests).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  test.each([
    ["refused", REFUSED, 3],
    ["answered without credits", { status: 200, body: { code: 200, success: true, data: {} } }, 1],
  ])("a key that is %s is not saved", async (_name, answer, exit) => {
    store("test-earlier-key");
    reply = answer;
    const r = await call(["auth", "login", "--key"], { readStdin: async () => KEY });
    expect(r.code).toBe(exit);
    expect(stored()).toEqual({ apiKey: "test-earlier-key" });
  });

  test.each([
    [["auth", "login", "--key", KEY]],
    [["auth", "login", `--key=${KEY}`]],
    [["auth", "login", KEY]],
    [["auth", "status", KEY]],
    [["auth", "--key", KEY]],
    [["--key", KEY, "auth", "login"]],
  ])("%# a key on the command line exits 2 and is not repeated", async (argv) => {
    const r = await call(argv, { ...TERMINAL, readStdin: async () => KEY });
    expect(r.code).toBe(2);
    expect(requests).toEqual([]);
  });

  test("says when the environment variable will be used instead", async () => {
    const r = await call(["auth", "login", "--key"], { readStdin: async () => KEY, env: { LOCAL_FALCON_API_KEY: "test-other-key" } });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("LOCAL_FALCON_API_KEY is also set, and is used");
  });

  test("says when the environment variable is set but not valid", async () => {
    const env = { LOCAL_FALCON_API_KEY: `${KEY} two` };
    const r = await call(["auth", "login", "--key"], { readStdin: async () => KEY, env });
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/LOCAL_FALCON_API_KEY .*not a valid API key.*[Uu]nset it/);
    expect(r.stderr).not.toContain("is used");
    const out = await call(["auth", "logout"], { env });
    expect(out.stderr).toMatch(/LOCAL_FALCON_API_KEY .*not a valid API key.*[Uu]nset it/);
  });

  test("a failure that quotes the key shows [key]", async () => {
    // A key no other test uses, so nothing else has registered it.
    const quoted = "test-quoted-key";
    reply = { status: 401, body: { code: 401, success: false, message: `The key ${quoted} is not valid.` } };
    const r = await call(["auth", "login", "--key"], { readStdin: async () => quoted });
    expect(r).toMatchObject({ code: 3, stderr: "The key [key] is not valid.\n" });
  });

  test("control characters in the account's email are not printed", async () => {
    reply = { status: 200, body: { ...ACCOUNT, data: { ...ACCOUNT.data, email: "a\u001b[2Jb" } } };
    const r = await call(["auth", "login", "--key"], { readStdin: async () => KEY });
    expect(r.stderr).not.toContain("\u001b");
  });
});

describe("auth login in a browser", () => {
  test.each([
    ["stdin is not a terminal", { ...TERMINAL, stdinTty: false }],
    ["stdout is not a terminal", { ...TERMINAL, stdoutTty: false }],
    ["stderr is not a terminal", { ...TERMINAL, stderrTty: false }],
    ["CI is set", { ...TERMINAL, env: { CI: "true" } }],
  ])("is not tried when %s", async (_name, over) => {
    const r = await call(["auth", "login"], over);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("--key");
    expect(r.stderr).toContain("LOCAL_FALCON_API_KEY");
    expect(requests).toEqual([]);
  });

  const withSignIn = (signIn: () => Promise<string>) =>
    commands.map((c) => (c.path.join(" ") === "auth login" ? { ...c, run: (ctx: Parameters<typeof login>[0]) => login(ctx, signIn) } : c));

  test("checks the key it gets, then saves only that", async () => {
    const r = await call(["auth", "login"], TERMINAL, withSignIn(async () => {
      expect(existsSync(file)).toBe(false);
      return KEY;
    }));
    expect(r.code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(stored()).toEqual({ apiKey: KEY });
  });

  test("saves nothing when the key is refused or the sign-in is cancelled", async () => {
    reply = REFUSED;
    expect((await call(["auth", "login"], TERMINAL, withSignIn(async () => KEY))).code).toBe(3);
    const cancelled = withSignIn(async () => { throw new CliError("Cancelled.", 4); });
    expect((await call(["auth", "login"], TERMINAL, cancelled)).code).toBe(4);
    expect(existsSync(file)).toBe(false);
  });
});

describe("Ctrl-C while the key is checked", () => {
  test.each([
    ["the browser", ["auth", "login"]],
    ["--key", ["auth", "login", "--key"]],
  ])("after %s exits 4 and saves nothing", async (_name, argv) => {
    const before = process.listenerCount("SIGINT");
    let answer!: () => void;
    onRequest = () => {
      setTimeout(() => process.emit("SIGINT"), 0);
      return new Promise((resolve) => { answer = resolve; });
    };
    const table = commands.map((c) =>
      c.path.join(" ") === "auth login" ? { ...c, run: (ctx: Parameters<typeof login>[0]) => login(ctx, async () => KEY) } : c,
    );
    const r = await call(argv, { ...TERMINAL, ask: async () => KEY }, table);
    expect(r).toEqual({ code: 4, stdout: "", stderr: "Cancelled. Nothing was saved.\n" });
    // The account's answer arriving afterwards changes nothing.
    answer();
    await new Promise((resolve) => noWaiting.timer(() => resolve(undefined), 10));
    expect(existsSync(file)).toBe(false);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});

describe("auth status", () => {
  test.each([
    ["file", {}],
    ["environment", { LOCAL_FALCON_API_KEY: KEY }],
  ])("says the key comes from the %s", async (source, env) => {
    store(source === "file" ? KEY : "test-unused-key");
    const r = await call(["auth", "status"], { env });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ source, email: "owner@example.com", plan: "Starter", credits: 174 });
    expect(requests[0].authorization).toBe(`Bearer ${KEY}`);
    const table = await call(["auth", "status"], { env, stdoutTty: true });
    expect(table.stdout).toContain(source);
    expect(table.stdout).toContain("174");
  });

  test("exits 3 when not signed in, and sends nothing", async () => {
    const r = await call(["auth", "status"]);
    expect(r).toMatchObject({ code: 3, stdout: "" });
    expect(r.stderr).toContain("localfalcon auth login");
    expect(requests).toEqual([]);
  });

  test("exits 3 when the key is refused", async () => {
    store();
    reply = REFUSED;
    expect(await call(["auth", "status"])).toMatchObject({ code: 3, stdout: "" });
  });
});

describe("auth logout", () => {
  test("deletes the file and sends nothing", async () => {
    store();
    const r = await call(["auth", "logout"]);
    expect(r.code).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(requests).toEqual([]);
    expect(r.stderr).toContain("stay connected");
    expect(r.stderr).not.toContain("LOCAL_FALCON_API_KEY");
  });

  test("says when there was no key, and when the environment variable is still set", async () => {
    const r = await call(["auth", "logout"], { env: { LOCAL_FALCON_API_KEY: KEY } });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("No key was stored");
    expect(r.stderr).toContain("LOCAL_FALCON_API_KEY is still set");
  });

  test("deletes a damaged file too", async () => {
    store();
    writeFileSync(file, KEY);
    expect((await call(["auth", "logout"])).code).toBe(0);
    expect(existsSync(file)).toBe(false);
  });
});

describe("account", () => {
  test("shows the plan and credits", async () => {
    store();
    const r = await call(["account"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ plan: "Starter", credits: 174 });
  });

  test("an account without a plan has none", async () => {
    store();
    reply = { status: 200, body: { ...ACCOUNT, data: { ...ACCOUNT.data, package: [] } } };
    expect(JSON.parse((await call(["account"])).stdout)).toEqual({ plan: null, credits: 174 });
  });

  test("exits 3 when not signed in", async () => {
    expect((await call(["account"])).code).toBe(3);
  });
});
