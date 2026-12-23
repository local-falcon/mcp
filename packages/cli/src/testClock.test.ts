import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { noWaiting } from "./testClock.js";

// External I/O is replaced at the HTTP boundary: no test can reach the live API.
mock.module("node-fetch", () => ({ default: async () => ({ ok: true, status: 200, text: async () => '{"success":true,"data":{}}' }) }));
const { fetchLocalFalconAccountInfo } = await import("../../../localfalcon.js");

const realNow = Date.now;
const realSetTimeout = globalThis.setTimeout;
/** Sends as many requests as the limiter allows at once, and returns how long that took. */
async function fill() {
  const started = performance.now();
  await Promise.all(Array.from({ length: 5 }, () => fetchLocalFalconAccountInfo("test-only-key")));
  return performance.now() - started;
}

beforeEach(noWaiting.begin);
afterEach(noWaiting.end);

test.each([["now", 0], ["later than the real clock", 3_600_000], ["earlier", -10_000_000]])("requests sent %s hold up nothing", async (_name, offset) => {
  await fill(); // Clears what other test files left.
  Date.now = () => realNow() + offset;
  await fill();
  noWaiting.begin();
  expect(await fill()).toBeLessThan(700);
});

test("requests sent without waiting do not hold up the real clock", async () => {
  await fill();
  await fill();
  noWaiting.end();
  expect(await fill()).toBeLessThan(700);
});

test("the real clock and timers come back, however often it is begun", () => {
  noWaiting.begin();
  noWaiting.end();
  expect(Date.now).toBe(realNow);
  expect(globalThis.setTimeout).toBe(realSetTimeout);
});
