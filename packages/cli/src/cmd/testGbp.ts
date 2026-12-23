import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noWaiting } from "../testClock.js";
import { testIo } from "../testIo.js";

export type Request = { path: string; fields: Record<string, string> };
export type Reply = { status?: number; body?: unknown };
export type Answer = (request: Request, index: number) => Reply | Promise<Reply>;

export const PLACE = "ChIJexample123abc456";
export const REVIEW = "AbFvOq_review-1";
export const POST = "3921";

export const ok = (data: unknown): Reply => ({ body: { code: 200, success: true, message: false, data } });
export const refused = (status: number, message: string, code_desc?: string): Reply => ({ status, body: { code: status, code_desc, success: false, message } });
export const dropped = (): never => { throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }); };

export const profile = () => ({
  name: "locations/1",
  title: "Example Cafe",
  storefrontAddress: { regionCode: "US", languageCode: "en", postalCode: "16501", administrativeArea: "PA", locality: "Erie", addressLines: ["118 Harbor St"] },
  websiteUri: "https://www.example.com/",
  phoneNumbers: { primaryPhone: "(814) 555-0100", additionalPhones: ["(814) 555-0101"] },
  profile: { description: "Coffee by the lake." },
  serviceArea: { businessType: "CUSTOMER_AND_BUSINESS_LOCATION", places: { placeInfos: [{ placeName: "Erie, PA", placeId: "ChIJerie" }] } },
  regularHours: {
    periods: [
      { openDay: "MONDAY", openTime: { hours: 9 }, closeDay: "MONDAY", closeTime: { hours: 12 } },
      { openDay: "MONDAY", openTime: { hours: 13 }, closeDay: "MONDAY", closeTime: { hours: 17, minutes: 30 } },
      { openDay: "TUESDAY", openTime: { hours: 0 }, closeDay: "TUESDAY", closeTime: { hours: 24 } },
    ],
  },
  specialHours: { specialHourPeriods: [{ startDate: { year: 2026, month: 12, day: 25 }, closed: true }] },
}) as any;

export const review = (more: object = {}) => ({
  review_id: REVIEW, rating: 4, comment: "Great coffee.\nSlow service.", reviewer: "Sam R.", date_created: "2026-02-01T10:00:00Z", reply: false, reply_date: false, ...more,
});

export const post = (more: object = {}) => ({
  post_id: POST, name: "accounts/1/locations/1/localPosts/3921", summary: "Open late on Friday.", topic_type: "STANDARD", state: "LIVE", language: "en",
  call_to_action: { action_type: "LEARN_MORE", url: "https://www.example.com/friday" }, event: false, offer: false, media: [], ...more,
});

const EDITS = ["create-post", "update-post", "update-location", "update-hours", "reply-review"].map((name) => `/v2/gbp/${name}/`);

/**
 * Replaces the HTTP layer with a made-up profile and gives each test a home folder of its own.
 * `begin` goes before each test and `end` after it. The clock moves only when `clock.now` is set.
 */
export async function gbpHarness(mockModule: (name: string, factory: () => object) => unknown) {
  const requests: Request[] = [];
  const state = { answers: {} as Record<string, Answer>, home: "", listeners: 0 };
  const clock = { now: 1_800_000_000_000 };
  mockModule("node-fetch", () => ({
    default: async (url: unknown, init?: { body?: unknown }) => {
      const { hostname, pathname: path } = new URL(String(url));
      if (hostname !== "api.localfalcon.com") throw new Error(`unexpected host ${hostname}`);
      const fields: Record<string, string> = {};
      if (init?.body instanceof FormData) for (const [key, value] of init.body.entries()) if (key !== "request_source") fields[key] = String(value);
      const request = { path, fields };
      const index = requests.filter((r) => r.path === path).length;
      requests.push(request);
      if (!state.answers[path]) throw new Error(`unexpected request to ${path}`);
      const { status = 200, body } = await state.answers[path](request, index);
      return { ok: status < 300, status, text: async () => JSON.stringify(body) };
    },
  }));
  const { run } = await import("../commands.js");

  return {
    requests,
    clock,
    answers: () => state.answers,
    home: () => state.home,
    folder: () => join(state.home, ".localfalcon"),
    edits: () => requests.filter((r) => EDITS.includes(r.path)),
    begin() {
      noWaiting.begin();
      state.home = mkdtempSync(join(tmpdir(), "localfalcon-gbp-"));
      state.listeners = process.listenerCount("SIGINT");
      requests.length = 0;
      clock.now = 1_800_000_000_000;
      state.answers = {
        "/v2/gbp/location/": () => ok(profile()),
        "/v2/gbp/reviews/": () => ok({ count: 1, locations: [{ place_id: PLACE, reviews: [review()] }] }),
        "/v2/gbp/posts/": () => ok({ place_id: PLACE, count: 1, next_token: false, posts: [post()] }),
        "/v2/gbp/create-post/": () => ok(post({ post_id: "4000", summary: "New" })),
        "/v2/gbp/update-post/": () => ok(post()),
        "/v2/gbp/update-location/": () => ok(profile()),
        "/v2/gbp/update-hours/": () => ok(profile()),
        "/v2/gbp/reply-review/": ({ fields }) =>
          ok({ count: 1, succeeded: 1, failed: 0, results: [{ place_id: PLACE, review_id: fields.review_id, success: true, error: false, message: false, reply: fields.reply }] }),
      };
    },
    end() {
      noWaiting.end();
      rmSync(state.home, { recursive: true, force: true });
      if (process.listenerCount("SIGINT") !== state.listeners) throw new Error("Ctrl-C is still being listened for.");
    },
    async call(argv: string[], over: Parameters<typeof testIo>[0] = {}) {
      const { io, written } = testIo({ env: { LOCAL_FALCON_API_KEY: "test-only-key" }, home: state.home, now: () => clock.now, ...over });
      const code = await run(argv, io);
      const all = written.stdout + written.stderr;
      if (/_mcp_|LocalFalconGbp|test-only-key/.test(all)) throw new Error(`This must not be shown:\n${all}`);
      return { code, ...written };
    },
  };
}

/** A person at a terminal who gives these answers. */
export function person(...given: string[]) {
  const asked: { question: string; fresh?: boolean }[] = [];
  return {
    asked,
    io: {
      stdinTty: true, stdoutTty: true, stderrTty: true,
      ask: async (question: string, _hidden?: boolean, fresh?: boolean) => {
        asked.push({ question, fresh });
        if (!given.length) throw new Error("no more answers");
        return given.shift()!;
      },
    },
  };
}
