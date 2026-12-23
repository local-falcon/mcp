import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";

// External I/O is replaced at the HTTP boundary: no test can reach the live API.
const requests: string[] = [];
type Reply = () => unknown;
let reply: Reply;
mock.module("node-fetch", () => ({
  default: async (url: unknown) => {
    requests.push(String(url));
    return reply();
  },
}));
const {
  fetchLocalFalconAccountInfo,
  fetchLocalFalconReport,
  fetchLocalFalconReports,
  runLocalFalconCampaign,
  runLocalFalconScan,
  searchForLocalFalconBusinessLocation,
} = await import("../../../localfalcon.js");
const { resetProcessRequestSource } = await import("../../../requestSource.js");
// A copy of its own: requests that other test files leave open count as running in the shared one.
const { callApi, callSpending, requireKey } = await import("./api.js?own" as "./api.js");
const { CliError, EXIT, hideKey } = await import("./errors.js");
const { endApiCall } = await import("./telemetryStub.js");
const { testIo } = await import("./testIo.js");
const { noWaiting } = await import("./testClock.js");

const { io } = testIo();

const KEY = "test-only-key";
const CHECK = "localfalcon scan list";
const TOOL_NAMES = /AccountInformation|(get|list|run|search|save|view)(For)?LocalFalcon/;

const http = (status: number, body: unknown): Reply => () => ({
  ok: status < 300,
  status,
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});
const refused = (status: number, message: string) => http(status, { code: status, success: false, message });
const throwing = (props: { name?: string; code?: string }): Reply => () => {
  throw Object.assign(new Error("request to https://api.localfalcon.com failed"), props);
};

const realSource = process.env.LOCAL_FALCON_REQUEST_SOURCE;
beforeAll(() => {
  noWaiting.begin();
  process.env.LOCAL_FALCON_REQUEST_SOURCE = "chatgpt";
  resetProcessRequestSource();
});
afterAll(() => {
  noWaiting.end();
  if (realSource === undefined) delete process.env.LOCAL_FALCON_REQUEST_SOURCE;
  else process.env.LOCAL_FALCON_REQUEST_SOURCE = realSource;
  resetProcessRequestSource();
});

afterEach(() => {
  for (const url of requests) {
    expect(new URL(url).hostname).toBe("api.localfalcon.com");
    expect(new URL(url).searchParams.get("request_source")).toBe("cli");
  }
  requests.length = 0;
});

const read = () => callApi(io, () => fetchLocalFalconAccountInfo(KEY));
const spend = () =>
  callSpending(io, "Business search", CHECK, () => searchForLocalFalconBusinessLocation(KEY, "cafe", "google"));
const scan = () =>
  callSpending(io, "Scan", CHECK, () => runLocalFalconScan(KEY, "place", "coffee", "1", "2", "3", "1", "mi", "google"), {
    expectsReportKey: true,
  });
const campaign = () => callSpending(io, "Campaign run", CHECK, () => runLocalFalconCampaign(KEY, "abc"));

async function failure(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(CliError);
    const caught = error as InstanceType<typeof CliError>;
    expect(caught.message).not.toMatch(TOOL_NAMES);
    expect(caught.message).not.toContain(KEY);
    return caught;
  }
  throw new Error("expected a failure");
}

const credits = "You do not have enough credits to run this.";
const rows: Array<[string, Reply, number, number]> = [
  ["401", refused(401, "Invalid API key."), EXIT.signIn, EXIT.signIn],
  ["403 about credits", refused(403, credits), EXIT.notRun, EXIT.notRun],
  ["200 success:false about credits", http(200, { success: false, message: credits }), EXIT.notRun, EXIT.notRun],
  ["200 success:false", http(200, { success: false, message: "Not possible." }), EXIT.apiFailure, EXIT.apiFailure],
  ["200 success:false with a 500 code", http(200, { code: 500, success: false, message: "No." }), EXIT.apiFailure, EXIT.apiFailure],
  ["400", refused(400, "Bad grid size."), EXIT.apiFailure, EXIT.apiFailure],
  ["403 not about credits", refused(403, "Not yours."), EXIT.apiFailure, EXIT.apiFailure],
  ["404", refused(404, "No such thing."), EXIT.apiFailure, EXIT.apiFailure],
  ["429", refused(429, "Too many."), EXIT.apiFailure, EXIT.apiFailure],
  ["500", refused(500, "Broken."), EXIT.apiFailure, EXIT.outcomeUnknown],
  ["500 with a 200 code", http(500, { code: 200, success: false, message: "No." }), EXIT.apiFailure, EXIT.outcomeUnknown],
  ["502 with a 400 code", http(502, { code: 400, success: false, message: "No." }), EXIT.apiFailure, EXIT.outcomeUnknown],
  ["400 about credits", refused(400, credits), EXIT.notRun, EXIT.notRun],
  ["402 about credits", refused(402, credits), EXIT.notRun, EXIT.notRun],
  ["429 about credits", refused(429, credits), EXIT.notRun, EXIT.notRun],
  ["401 about credits", refused(401, credits), EXIT.signIn, EXIT.signIn],
  ...[400, 402, 403].map((code): [string, Reply, number, number] => [
    `200 success:false about credits with a ${code} code`,
    http(200, { code, success: false, message: credits }),
    EXIT.notRun,
    EXIT.notRun,
  ]),
  ["200 that is not JSON", http(200, "<html>"), EXIT.apiFailure, EXIT.outcomeUnknown],
  ["502 that is not JSON", http(502, "<html>"), EXIT.apiFailure, EXIT.outcomeUnknown],
  ["timed out", throwing({ name: "AbortError" }), EXIT.apiFailure, EXIT.outcomeUnknown],
  ["connection reset", throwing({ code: "ECONNRESET" }), EXIT.apiFailure, EXIT.outcomeUnknown],
  ["no error code", throwing({}), EXIT.apiFailure, EXIT.outcomeUnknown],
  ["ENOTFOUND", throwing({ code: "ENOTFOUND" }), EXIT.apiFailure, EXIT.apiFailure],
  ["ECONNREFUSED", throwing({ code: "ECONNREFUSED" }), EXIT.apiFailure, EXIT.apiFailure],
  ["EAI_AGAIN", throwing({ code: "EAI_AGAIN" }), EXIT.apiFailure, EXIT.apiFailure],
];

describe.each(rows)("%s", (name, answer, readExit, spendExit) => {
  test("callApi", async () => {
    reply = answer;
    expect((await failure(read)).exit).toBe(readExit);
    expect(requests).toHaveLength(name === "429" ? 4 : 1);
  });

  test("callSpending", async () => {
    reply = answer;
    const error = await failure(spend);
    expect(error.exit).toBe(spendExit);
    expect(requests).toHaveLength(1);
    if (spendExit === EXIT.outcomeUnknown) {
      expect(error.message).toContain("Do not run it again");
      expect(error.message).toContain(CHECK);
    } else {
      expect(error.message).not.toContain("Do not run it again");
    }
  });
});

describe("a reply that stops after its headers", () => {
  let end = (_text: string) => {};
  const stalled: Reply = () => ({ ok: true, status: 200, text: () => new Promise<string>((resolve) => { end = resolve; }) }) as ReturnType<Reply>;
  const limits: number[] = [];
  const short = { ...io, after: (ms: number, fn: () => void) => { limits.push(ms); const timer = noWaiting.timer(fn, 5); return () => clearTimeout(timer); } };

  test("ends a read with a failure, and is not tried again", async () => {
    reply = stalled;
    const error = await failure(() => callApi(short, () => fetchLocalFalconAccountInfo(KEY)));
    expect(error).toMatchObject({ exit: EXIT.apiFailure, message: "The request to Local Falcon timed out." });
    // The shared client can take four tries of 30 seconds, and the waits between them.
    expect(limits.at(-1)).toBeGreaterThanOrEqual(130_000);
    expect(requests).toHaveLength(1);
    end("{}");
    await new Promise((resolve) => noWaiting.timer(resolve, 5));
  });
});

describe("a 2xx reply that says it failed", () => {
  test.each([[undefined], [null], [""], ["  "], [false], [{}]])("with the message %p is an unknown outcome once sent", async (message) => {
    for (const code of [200, 400, 401]) {
      reply = http(200, { code, success: false, message });
      const error = await failure(spend);
      expect(error.exit).toBe(EXIT.outcomeUnknown);
      expect(error.message).toEndWith("Local Falcon did not confirm the request.");
      expect(requests).toHaveLength(1);
      requests.length = 0;
    }
  });

  test("without a message is a plain failure for a read", async () => {
    reply = http(200, { success: false });
    expect(await failure(read)).toMatchObject({ exit: EXIT.apiFailure, message: "The request was refused." });
  });

  test("a 4xx reply without a message is still a refusal", async () => {
    reply = http(400, { success: false });
    expect((await failure(spend)).exit).toBe(EXIT.apiFailure);
  });
});

describe("too many requests", () => {
  const tooMany = refused(429, "Too many.");
  /** A read whose replies come in this order, with the waits before each further try. */
  async function readWith(replies: Reply[], retryAfter?: string) {
    const waits: number[] = [];
    let n = 0;
    const result = await callApi({ sleep: async (ms) => { waits.push(ms); }, after: () => () => {} }, async () => {
      reply = replies[Math.min(n++, replies.length - 1)];
      const headers = { get: (name: string) => (name === "retry-after" ? retryAfter ?? null : null) };
      endApiCall(undefined, { headers });
      return fetchLocalFalconAccountInfo(KEY);
    }).catch((error) => error);
    return { result, waits };
  }

  test("a read is tried again, up to three times, after longer and longer waits", async () => {
    const { result, waits } = await readWith([tooMany]);
    expect(result).toMatchObject({ exit: EXIT.apiFailure, message: "Too many." });
    expect(waits).toEqual([1_000, 2_000, 4_000]);
    expect(requests).toHaveLength(4);
  });

  test("a read that is answered on a later try is a success", async () => {
    const { result, waits } = await readWith([tooMany, tooMany, http(200, { success: true, data: {} })]);
    expect(result).toEqual({ success: true, data: {} });
    expect(waits).toEqual([1_000, 2_000]);
  });

  test.each([["3", [3_000, 3_000, 3_000]], ["0", [0, 0, 0]], ["10", [10_000, 10_000, 10_000]], ["11", [1_000, 2_000, 4_000]], ["soon", [1_000, 2_000, 4_000]]])(
    "a Retry-After of %s",
    async (retryAfter, expected) => {
      expect((await readWith([tooMany], retryAfter)).waits).toEqual(expected);
    },
  );

  test("a reply that is not JSON counts too, and a 429 inside a 200 reply does not", async () => {
    expect((await readWith([http(429, "<html>")])).waits).toHaveLength(3);
    expect((await readWith([http(200, { code: 429, success: false, message: "No." })])).waits).toEqual([]);
  });

  test("a request that can spend credits is sent once", async () => {
    reply = tooMany;
    let slept = 0;
    const own = { ...io, sleep: async () => { slept++; } };
    expect((await failure(() => callSpending(own, "Campaign run", CHECK, () => runLocalFalconCampaign(KEY, "abc")))).exit).toBe(EXIT.apiFailure);
    expect(requests).toHaveLength(1);
    expect(slept).toBe(0);
  });
});

test("the caller's note follows the command to check with", async () => {
  reply = refused(500, "Something broke");
  const send = () => searchForLocalFalconBusinessLocation(KEY, "cafe", "google");
  const error = await failure(() => callSpending(io, "Search", CHECK, send, { note: "It can take a minute." }));
  expect(error.message).toEndWith(`Check first with "${CHECK}". It can take a minute. Local Falcon said: Something broke`);
});

describe("messages", () => {
  test("use the API's own words", async () => {
    reply = refused(401, "Invalid API key.");
    expect((await failure(read)).message).toBe("Invalid API key.");
  });

  test("leave out wording written for AI tools", async () => {
    reply = refused(403, "This place has not been added to your saved locations.");
    expect((await failure(scan)).message).toBe("This place has not been added to your saved locations.");
  });

  test("are a plain sentence when the API gives none", async () => {
    reply = http(401, {});
    expect((await failure(read)).message).toBe("The API key was not accepted.");
  });
});

describe("the unknown-outcome message", () => {
  const warning =
    `Business search may have gone through and used credits. Do not run it again. Check first with "${CHECK}".`;

  test.each(["Please try again.", "Retry in a minute.", "Submit the search again", "Please try later."])(
    "leaves out %p",
    async (text) => {
      reply = refused(500, text);
      expect((await failure(spend)).message).toBe(warning);
    },
  );

  test("puts the API's words last, under its name", async () => {
    reply = refused(500, "Something broke");
    expect((await failure(spend)).message).toBe(`${warning} Local Falcon said: Something broke`);
  });

  test("gives its own reason when the API gave none", async () => {
    reply = throwing({ name: "AbortError" });
    expect((await failure(spend)).message).toBe(`${warning} The request to Local Falcon timed out.`);
    reply = http(500, { code: 429 });
    expect((await failure(spend)).message).toBe(warning);
  });
});

describe("a campaign left behind", () => {
  const leftBehind = (status: number): Reply =>
    http(status, { code: status, success: false, message: "Not started.", data: { campaign_key: "c1" } });

  test.each([
    [400, EXIT.apiFailure],
    [500, EXIT.outcomeUnknown],
    [200, EXIT.apiFailure],
  ])("is named after a %p reply", async (status, exit) => {
    reply = leftBehind(status);
    const error = await failure(spend);
    expect(error.exit).toBe(exit);
    expect(error.detail).toEqual({ campaign_key: "c1" });
  });

  test("is named by callApi too", async () => {
    reply = leftBehind(400);
    expect((await failure(read)).detail).toEqual({ campaign_key: "c1" });
  });
});

describe("the API key", () => {
  test.each([400, 500, 200])("is replaced in the text of a %p reply", async (status) => {
    hideKey(KEY);
    reply = http(status, { success: false, message: `Key ${KEY} (${KEY}) is wrong.`, data: { campaign_key: KEY } });
    for (const run of [read, spend]) {
      const error = await failure(run);
      expect(error.message).toContain("Key [key] ([key]) is wrong.");
      expect(error.detail).toEqual({ campaign_key: "[key]" });
    }
  });
});

describe("failures thrown by a report read", () => {
  test.each([
    [credits, EXIT.notRun],
    ["Not possible.", EXIT.apiFailure],
  ])("200 success:false: %s", async (message, exit) => {
    reply = http(200, { success: false, message });
    const run = () => fetchLocalFalconReport(KEY, "abc");
    for (const wrapped of [() => callApi(io, run), () => callSpending(io, "Read", CHECK, run)]) {
      const error = await failure(wrapped);
      expect(error.exit).toBe(exit);
      expect(error.message).toBe(message);
    }
  });

  test("retries reads on a server error", async () => {
    reply = refused(500, "Broken.");
    expect((await failure(() => callApi(io, () => fetchLocalFalconReports(KEY)))).exit).toBe(EXIT.apiFailure);
    expect(requests).toHaveLength(4);
  });
});

describe("spending results", () => {
  test("a finished scan is returned", async () => {
    const body = { success: true, data: { report_key: "r1" } };
    reply = http(200, body);
    expect(await scan()).toEqual(body);
  });

  test("a scan still processing with a report key is a success", async () => {
    reply = http(202, { success: true, data: { report_key: "r1" } });
    expect(await scan()).toMatchObject({ report_key: "r1" });
    // The default check agrees: a report key confirms the submission.
    const run = () => runLocalFalconScan(KEY, "place", "coffee", "1", "2", "3", "1", "mi", "google");
    expect(await callSpending(io, "Scan", CHECK, run)).toMatchObject({ report_key: "r1" });
  });

  test.each([
    ["a success with no report key", http(200, { success: true })],
    ["processing with no report key", http(202, { success: true, data: {} })],
    ["a timeout", throwing({ name: "AbortError" })],
  ])("scan: %s is unknown", async (_name, answer) => {
    reply = answer;
    const error = await failure(scan);
    expect(error.exit).toBe(EXIT.outcomeUnknown);
    expect(error.message).toContain("Do not run it again");
    expect(error.message).toContain(CHECK);
    expect(requests).toHaveLength(1);
  });

  test("a campaign run that timed out is unknown", async () => {
    reply = throwing({ name: "AbortError" });
    const error = await failure(campaign);
    expect(error.exit).toBe(EXIT.outcomeUnknown);
    expect(error.message).toContain(CHECK);
    expect(requests).toHaveLength(1);
  });

  test("an accepted campaign run needs no report key", async () => {
    reply = http(200, { success: true });
    expect(await campaign()).toEqual({ success: true });
  });
});

describe("console.error", () => {
  test("stays quiet until the last of overlapping calls ends, then comes back", async () => {
    const real = console.error;
    const seen: unknown[] = [];
    const spy = (...args: unknown[]) => void seen.push(args);
    console.error = spy;
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const slow = callApi(io, async () => {
        await gate;
        console.error("late");
      });
      await callApi(io, async () => console.error("early"));
      expect(console.error).not.toBe(spy);
      release();
      await slow;
      expect(console.error).toBe(spy);

      reply = http(200, "<html>");
      await failure(read);
      await failure(spend);
      expect(console.error).toBe(spy);
      expect(seen).toEqual([]);
    } finally {
      console.error = real;
    }
  });
});

describe("a reply that stops after its headers", () => {
  test.each([[undefined, 60_000], [120_000, 120_000]])("is given up at the limit (%p)", async (timeoutMs, expected) => {
    const real = console.error;
    let answer = (_text: string) => {};
    reply = () => ({ ok: true, status: 200, text: () => new Promise((resolve) => { answer = resolve; }) });
    const limits: number[] = [];
    let cancelled = 0;
    const after = (ms: number, fn: () => void) => {
      limits.push(ms);
      // The limit comes due once the request has been sent, which the rate limit can delay.
      const due = () => { if (requests.length) fn(); else noWaiting.timer(due, 5); };
      noWaiting.timer(due, 5);
      return () => { cancelled++; };
    };
    const error = await failure(() => callSpending({ after }, "Scan", CHECK, () => runLocalFalconCampaign(KEY, "abc"), { timeoutMs }));
    expect(error.exit).toBe(EXIT.outcomeUnknown);
    expect(error.message).toContain("timed out");
    expect(limits).toEqual([expected]);
    expect(cancelled).toBe(1);
    expect(requests).toHaveLength(1);

    // What the abandoned request does later shows nothing and leaves nothing changed.
    answer("<html>");
    await new Promise((resolve) => noWaiting.timer(resolve, 5));
    expect(console.error).toBe(real);
  });
});

describe("requireKey", () => {
  test("accepts a key", () => {
    expect(requireKey("aB3_-x", "report key")).toBe("aB3_-x");
    expect(requireKey("a".repeat(64), "report key")).toHaveLength(64);
  });

  test.each(["../account", "", "a b", "a?x=1", "a".repeat(65), "abc\n"])("refuses %p before any request", async (value) => {
    const error = await failure(() => callApi(io, () => fetchLocalFalconReport(KEY, requireKey(value, "report key"))));
    expect(error.exit).toBe(EXIT.usage);
    expect(error.message).toContain("report key");
    expect(requests).toHaveLength(0);
  });
});
