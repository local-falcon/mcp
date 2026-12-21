import { afterEach, expect, mock, spyOn, test } from "bun:test";

// External I/O is replaced at the HTTP boundary. No test can reach the real API.
let calls = 0;
mock.module("node-fetch", () => ({
  default: async () => {
    calls++;
    if (calls === 1) throw new Error("network connection lost");
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: {} }) };
  },
}));
const { fetchLocalFalconAccountInfo } = await import("./localfalcon");

afterEach(() => mock.restore());

// On STDIO, stdout carries JSON-RPC messages only.
test("a retry is logged to stderr, never to stdout", async () => {
  const out = spyOn(console, "log").mockImplementation(() => {});
  const err = spyOn(console, "error").mockImplementation(() => {});
  await fetchLocalFalconAccountInfo("test-only", "subscription");
  expect(calls).toBe(2);
  expect(out).not.toHaveBeenCalled();
  expect(err.mock.calls.some(([line]) => String(line).startsWith("Retrying after"))).toBe(true);
});

test("the API client has no call that writes to stdout", async () => {
  const source = await Bun.file(new URL("./localfalcon.ts", import.meta.url)).text();
  expect(source).not.toMatch(/console\.(log|info|debug)\(|process\.stdout/);
});
