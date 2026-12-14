import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Server } from "node:http";

// Domain verification files that AI platforms fetch from this host to prove we
// control it. Each must answer 200 with plain text and no redirect, without
// credentials, because the platform's checker sends none.
const MUSE_TOKEN = "8d9bc5a1cbcad015f569f803c5298c33a62df4f6a41e738784b268946b3ddf51";

describe("domain verification files", () => {
  let manager: { cleanup(): Promise<void> };
  let listener: Server;
  let base: string;

  beforeAll(async () => {
    const { SessionManager, createUnifiedServer } = await import("./index");
    manager = new SessionManager();
    listener = createUnifiedServer(manager as any, ["http"]).listen(0, "127.0.0.1");
    await new Promise<void>(resolve => listener.once("listening", resolve));
    base = `http://127.0.0.1:${(listener.address() as any).port}`;
  });

  afterAll(async () => {
    await manager.cleanup();
    listener.closeAllConnections();
    await new Promise<void>(resolve => listener.close(() => resolve()));
  });

  test("the Muse challenge file is served exactly, as plain text, with no redirect", async () => {
    const response = await fetch(`${base}/.well-known/muse-challenge/${MUSE_TOKEN}`, { redirect: "manual" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toStartWith("text/plain");
    expect(await response.text()).toBe(`muse-challenge=${MUSE_TOKEN}`);
  });

  test("another Muse challenge token is not served", async () => {
    const response = await fetch(`${base}/.well-known/muse-challenge/${"0".repeat(64)}`, { redirect: "manual" });
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("muse-challenge=");
  });

  test("the OpenAI challenge file is still served", async () => {
    const response = await fetch(`${base}/.well-known/openai-apps-challenge`, { redirect: "manual" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toStartWith("text/plain");
    expect(await response.text()).toBe("Qwq9UUOPu2HyUuzn_O5BqcB-vEX_O12G2JvAQbsDQ9w");
  });
});
