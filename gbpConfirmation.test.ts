import { afterEach, describe, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, ErrorCode, McpError, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { GateServer, GbpConfirmOperation } from "./gbpConfirmation";

// External I/O is replaced at the HTTP boundary. No test can reach a paid API.
// Each recorded request keeps the flattened form fields so the API-side literal
// token (`confirm`) and identifiers can be asserted.
type Recorded = { url: string; fields: Record<string, string> };
const requests: Recorded[] = [];
let responseBody: unknown = { success: true };
let responseStatus = 200;
mock.module("node-fetch", () => ({
  default: async (url: unknown, init?: { body?: unknown }) => {
    const fields: Record<string, string> = {};
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) fields[key] = String(value);
    }
    requests.push({ url: String(url), fields });
    return {
      ok: responseStatus >= 200 && responseStatus < 300,
      status: responseStatus,
      json: async () => responseBody,
      text: async () => JSON.stringify(responseBody),
    };
  },
}));
const { getServer } = await import("./server");
const { runWithRequestSource, deriveRequestSource } = await import("./requestSource");
const { createGbpConfirmationGate, resetConfirmationTokenState, describeGbpOperation, profileFieldWipe, stableStringify, isRemoteTransport, repeatConfirmsFor, CANCELLED_TEXT, DEFAULT_LOCAL_ELICIT_TIMEOUT_MS, DEFAULT_REMOTE_ELICIT_TIMEOUT_MS, REPEAT_ALREADY_APPROVED_NOTE, REPEAT_INSTRUCTIONS, REPEAT_MIN_GAP_MS, REPEAT_TOO_SOON_NOTE } = await import("./gbpConfirmation");
const { recordGbpGate } = await import("./telemetry/wrap");
const { NOOP_RECORDER, setRecorderForTests } = await import("./telemetry/recorder");

type ElicitHandler = (params: any) => ElicitResult | Promise<ElicitResult>;
const active: Array<{ client: Client; server: ReturnType<typeof getServer> }> = [];

async function connect(profile: "normal" | "chatgpt", elicitation?: { capability: object; handler: ElicitHandler }, apiKey = "test-only", source?: string) {
  // In-memory transports have no session ID; this is a fixture credential only.
  const server = runWithRequestSource({ value: source ?? (profile === "chatgpt" ? "chatgpt" : "claude"), tier: 4 },
    () => getServer(new Map([[undefined as any, { apiKey }]])));
  const client = new Client({ name: "gbp-confirm-test", version: "1" },
    elicitation ? { capabilities: { elicitation: elicitation.capability } } : {});
  if (elicitation) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => elicitation.handler(request.params));
  }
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
  responseBody = { success: true };
  responseStatus = 200;
  delete process.env.GBP_CONFIRM_TIMEOUT_MS;
  delete process.env.GBP_REPEAT_CONFIRM_SOURCES;
  resetConfirmationTokenState();
  setRecorderForTests(undefined);
});

function textOf(result: any): string {
  return result.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
}
function payload(result: any): any { return JSON.parse(textOf(result)); }
const accept = (): ElicitResult => ({ action: "accept", content: { confirm: true } });

const PLACE = "ChIJ-test-place";
const DELETE_POST = { action: "delete", placeId: PLACE, postId: "post-1" };
const WRITE_TOOLS = [
  "manageLocalFalconGbpPosts", "manageLocalFalconGbpMedia", "manageLocalFalconGbpReviewReplies",
  "manageLocalFalconGbpActionLinks", "manageLocalFalconGbpServices", "updateLocalFalconGbpProfile",
];

const GATED: Array<{ name: string; args: Record<string, unknown>; operation: GbpConfirmOperation; endpoint: string }> = [
  { name: "manageLocalFalconGbpPosts", args: DELETE_POST, operation: "DELETE_POST", endpoint: "delete-post" },
  { name: "manageLocalFalconGbpMedia", args: { action: "delete", placeId: PLACE, mediaId: "media-1" }, operation: "DELETE_MEDIA", endpoint: "delete-media" },
  { name: "manageLocalFalconGbpReviewReplies", args: { action: "delete", placeId: PLACE, reviewId: "review-1" }, operation: "DELETE_REPLY", endpoint: "delete-review-reply" },
  { name: "manageLocalFalconGbpActionLinks", args: { action: "delete", placeId: PLACE, linkId: "link-1" }, operation: "DELETE_LINK", endpoint: "delete-link" },
  { name: "manageLocalFalconGbpServices", args: { action: "replace", placeId: PLACE, services: [{ name: "Roof repair" }] }, operation: "REPLACE_SERVICES", endpoint: "replace-services" },
  { name: "updateLocalFalconGbpProfile", args: { action: "status", placeId: PLACE, status: "CLOSED_PERMANENTLY" }, operation: "CLOSED_PERMANENTLY", endpoint: "update-status" },
  { name: "updateLocalFalconGbpProfile", args: { action: "attributes", placeId: PLACE, attributes: [{ name: "has_wifi", values: [true] }] }, operation: "SET_ATTRIBUTES", endpoint: "update-attributes" },
];

const UNGATED: Array<{ name: string; args: Record<string, unknown>; endpoint: string }> = [
  { name: "manageLocalFalconGbpPosts", args: { action: "create", placeId: PLACE, summary: "Open late on Fridays" }, endpoint: "create-post" },
  { name: "manageLocalFalconGbpPosts", args: { action: "update", placeId: PLACE, postId: "post-1", summary: "Edited" }, endpoint: "update-post" },
  { name: "manageLocalFalconGbpMedia", args: { action: "update", placeId: PLACE, mediaId: "media-1", category: "INTERIOR" }, endpoint: "update-media" },
  { name: "manageLocalFalconGbpReviewReplies", args: { action: "reply", placeId: PLACE, reviewId: "review-1", reply: "Thank you!" }, endpoint: "reply-review" },
  { name: "manageLocalFalconGbpActionLinks", args: { action: "create", placeId: PLACE, actionType: "APPOINTMENT", uri: "https://example.com/book" }, endpoint: "create-link" },
  { name: "manageLocalFalconGbpServices", args: { action: "add", placeId: PLACE, services: [{ name: "Roof repair" }] }, endpoint: "add-services" },
  { name: "manageLocalFalconGbpServices", args: { action: "remove", placeId: PLACE, names: ["Roof repair"] }, endpoint: "remove-services" },
  { name: "updateLocalFalconGbpProfile", args: { action: "status", placeId: PLACE, status: "CLOSED_TEMPORARILY" }, endpoint: "update-status" },
  { name: "updateLocalFalconGbpProfile", args: { action: "hours", placeId: PLACE, regular: [{ open_day: "MONDAY", open_time: "09:00", close_day: "MONDAY", close_time: "17:00" }] }, endpoint: "update-hours" },
];

// Every clear and every wholesale replace on the profile tool asks for approval,
// on action 'details' and on action 'hours'. The API has no literal token for
// these, so nothing named `confirm` goes on the wire.
const REGULAR = [{ open_day: "MONDAY", open_time: "09:00", close_day: "MONDAY", close_time: "17:00" }];
const SPECIAL = [{ date: "2026-12-25", closed: true }];
const SERVICE_ITEMS = [
  { freeFormServiceItem: { category: "gcid:roofing_contractor", label: { displayName: "Roof repair" } } },
  { structuredServiceItem: { serviceTypeId: "job_type_id:gutter_cleaning" } },
];
const CATEGORIES = { primaryCategory: { name: "categories/gcid:roofing_contractor" } };
const ERASE = `Erase from the Google Business Profile ${PLACE}: `;
const REPLACE = `Replace the whole value of these fields on the Google Business Profile ${PLACE}: `;

const WIPES: Array<{ label: string; args: Record<string, unknown>; endpoint: string; summary: string; warning?: string[]; sent: Record<string, string> }> = [
  { label: "details + clear 'serviceItems'", args: { action: "details", placeId: PLACE, clear: "serviceItems" }, endpoint: "update-location",
    summary: `${ERASE}serviceItems.`, warning: ["This is the ENTIRE service list."], sent: { clear: "serviceItems" } },
  { label: "details + replace 'categories, serviceItems' (several fields, with spaces)", args: { action: "details", placeId: PLACE, updates: { categories: CATEGORIES, serviceItems: SERVICE_ITEMS }, replace: "categories, serviceItems" }, endpoint: "update-location",
    summary: `${REPLACE}categories, serviceItems.`, warning: ["This is the ENTIRE service list.", "This changes the profile's categories."],
    sent: { replace: "categories, serviceItems", "updates[serviceItems][0][freeFormServiceItem][label][displayName]": "Roof repair" } },
  { label: "details + clear 'labels'", args: { action: "details", placeId: PLACE, clear: "labels" }, endpoint: "update-location",
    summary: `${ERASE}labels.`, sent: { clear: "labels" } },
  { label: "details + replace 'phoneNumbers'", args: { action: "details", placeId: PLACE, updates: { phoneNumbers: { primaryPhone: "+1 555 0100" } }, replace: "phoneNumbers" }, endpoint: "update-location",
    summary: `${REPLACE}phoneNumbers.`, sent: { replace: "phoneNumbers", "updates[phoneNumbers][primaryPhone]": "+1 555 0100" } },
  { label: "hours + clear 'regular'", args: { action: "hours", placeId: PLACE, clear: "regular" }, endpoint: "update-hours",
    summary: `${ERASE}regular hours.`, sent: { clear: "regular" } },
  { label: "hours + replace 'special' with special given", args: { action: "hours", placeId: PLACE, special: SPECIAL, replace: "special" }, endpoint: "update-hours",
    summary: `${REPLACE}special hours.`, sent: { replace: "special", "special[0][date]": "2026-12-25" } },
];

const NOT_WIPES: Array<{ label: string; args: Record<string, unknown>; endpoint: string }> = [
  { label: "details + updates { title }", args: { action: "details", placeId: PLACE, updates: { title: "New name" } }, endpoint: "update-location" },
  { label: "details + updates { phoneNumbers } with no replace", args: { action: "details", placeId: PLACE, updates: { phoneNumbers: { primaryPhone: "+1 555 0100" } } }, endpoint: "update-location" },
  { label: "details + updates { serviceItems } with no replace", args: { action: "details", placeId: PLACE, updates: { serviceItems: SERVICE_ITEMS } }, endpoint: "update-location" },
  { label: "details + clear '' and replace ' , '", args: { action: "details", placeId: PLACE, updates: { title: "New name" }, clear: "", replace: " , " }, endpoint: "update-location" },
  { label: "hours + regular with no clear or replace", args: { action: "hours", placeId: PLACE, regular: REGULAR }, endpoint: "update-hours" },
  { label: "hours + regular with clear '' and replace ' , '", args: { action: "hours", placeId: PLACE, regular: REGULAR, clear: "", replace: " , " }, endpoint: "update-hours" },
];

describe("clients that support form elicitation get a hard human gate", () => {
  test("an accepted approval dialog releases the API call with the literal token", async () => {
    const seen: any[] = [];
    const client = await connect("normal", { capability: { form: {} }, handler: (params) => { seen.push(params); return accept(); } });
    const result: any = await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: DELETE_POST });
    expect(seen).toHaveLength(1);
    expect(seen[0].mode).toBe("form");
    expect(seen[0].message).toContain("post-1");
    expect(seen[0].message).toContain(PLACE);
    expect(seen[0].message).toContain("cannot be recovered");
    expect(seen[0].requestedSchema.properties.confirm.type).toBe("boolean");
    expect(seen[0].requestedSchema.required).toContain("confirm");
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain("/gbp/delete-post/");
    expect(requests[0].fields.confirm).toBe("DELETE_POST");
    expect(requests[0].fields.post_id).toBe("post-1");
    expect(result.isError).toBeUndefined();
    expect(payload(result)).toEqual({ success: true });
  });

  const refusals: ElicitResult[] = [{ action: "decline" }, { action: "cancel" }, { action: "accept", content: { confirm: false } }];
  for (const outcome of refusals) {
    test(`${JSON.stringify(outcome)} leaves the profile untouched and mints no token`, async () => {
      const client = await connect("normal", { capability: { form: {} }, handler: () => outcome });
      const result: any = await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: DELETE_POST });
      expect(requests).toHaveLength(0);
      expect(textOf(result)).toBe(CANCELLED_TEXT);
      expect(result.isError).toBeUndefined();
    });
  }

  test("a legacy empty elicitation capability is treated as form support", async () => {
    let invoked = 0;
    const client = await connect("normal", { capability: {}, handler: () => { invoked++; return accept(); } });
    await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: DELETE_POST });
    expect(invoked).toBe(1);
    expect(requests).toHaveLength(1);
  });

  test("a failed dialog falls back to a token preview without approving anything", async () => {
    const client = await connect("normal", { capability: { form: {} }, handler: () => { throw new Error("dialog exploded"); } });
    const result: any = await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: DELETE_POST });
    expect(requests).toHaveLength(0);
    const preview = payload(result);
    expect(preview).toMatchObject({ confirmation_required: true, changed: false, approval_prompt: "failed" });
    expect(preview.approval_prompt_note).toContain("Confirm with the user in the conversation");
    expect(preview.confirmationToken).toMatch(/^[A-Za-z0-9_-]{48}$/);
    expect(result.isError).toBeUndefined();
    await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: { ...DELETE_POST, confirmationToken: preview.confirmationToken } });
    expect(requests).toHaveLength(1);
    expect(requests[0].fields.confirm).toBe("DELETE_POST");
  });

  test("an unanswered dialog falls back to a token after the timeout, and a late answer cannot approve", async () => {
    process.env.GBP_CONFIRM_TIMEOUT_MS = "200";
    let invoked = 0;
    const client = await connect("normal", { capability: { form: {} }, handler: async () => {
      invoked++;
      await new Promise((resolve) => setTimeout(resolve, 700));
      return accept();
    } });
    const started = Date.now();
    const result: any = await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: DELETE_POST });
    expect(Date.now() - started).toBeLessThan(650);
    expect(invoked).toBe(1);
    const preview = payload(result);
    expect(preview).toMatchObject({ confirmation_required: true, changed: false, approval_prompt: "timed_out" });
    expect(preview.approval_prompt_note).toContain("did not answer it within");
    expect(preview.confirmationToken).toMatch(/^[A-Za-z0-9_-]{48}$/);
    expect(result.isError).toBeUndefined();
    expect(requests).toHaveLength(0);
    // The human's late "accept" resolves after the server has already cancelled
    // the dialog request and returned the preview: it must not reach the API.
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(requests).toHaveLength(0);
    await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: { ...DELETE_POST, confirmationToken: preview.confirmationToken } });
    expect(requests).toHaveLength(1);
    expect(requests[0].fields.confirm).toBe("DELETE_POST");
  });

  test("a fabricated confirmationToken is ignored and the human is still asked", async () => {
    let invoked = 0;
    const client = await connect("normal", { capability: { form: {} }, handler: () => { invoked++; return { action: "decline" }; } });
    const result: any = await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: { ...DELETE_POST, confirmationToken: "deadbeefdeadbeefdeadbeefdeadbeef" } });
    expect(invoked).toBe(1);
    expect(requests).toHaveLength(0);
    expect(textOf(result)).toBe(CANCELLED_TEXT);
    expect(textOf(result)).not.toContain("confirmationToken");
  });

  for (const { name, args, endpoint } of UNGATED) {
    test(`${name} ${args.action}${args.status ? " " + args.status : ""} is not gated and never prompts`, async () => {
      let invoked = 0;
      const client = await connect("normal", { capability: { form: {} }, handler: () => { invoked++; return accept(); } });
      const result: any = await client.callTool({ name, arguments: args });
      expect(invoked).toBe(0);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toContain(`/gbp/${endpoint}/`);
      expect(requests[0].fields.confirm).toBeUndefined();
      expect(textOf(result)).not.toContain("confirmation_required");
    });
  }

  for (const { label, args, endpoint, summary, warning, sent } of WIPES) {
    test(`${label} is gated: nothing is sent before the dialog is accepted, one request after, none on decline`, async () => {
      const seen: Array<{ message: string; sentSoFar: number }> = [];
      const approving = await connect("normal", { capability: { form: {} }, handler: (params) => { seen.push({ message: params.message, sentSoFar: requests.length }); return accept(); } });
      const result: any = await approving.callTool({ name: "updateLocalFalconGbpProfile", arguments: args });
      expect(seen).toHaveLength(1);
      expect(seen[0].sentSoFar).toBe(0);
      expect(seen[0].message).toContain(summary);
      for (const fragment of warning ?? []) expect(seen[0].message).toContain(fragment);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toContain(`/gbp/${endpoint}/`);
      expect(requests[0].fields).toMatchObject(sent);
      expect(requests[0].fields.confirm).toBeUndefined();
      expect(result.isError).toBeUndefined();
      expect(payload(result)).toEqual({ success: true });

      requests.length = 0;
      const declining = await connect("normal", { capability: { form: {} }, handler: () => ({ action: "decline" }) });
      const refused: any = await declining.callTool({ name: "updateLocalFalconGbpProfile", arguments: args });
      expect(requests).toHaveLength(0);
      expect(textOf(refused)).toBe(CANCELLED_TEXT);
    });
  }

  for (const { label, args, endpoint } of NOT_WIPES) {
    test(`${label} is not gated and never prompts`, async () => {
      let invoked = 0;
      const client = await connect("normal", { capability: { form: {} }, handler: () => { invoked++; return accept(); } });
      const result: any = await client.callTool({ name: "updateLocalFalconGbpProfile", arguments: args });
      expect(invoked).toBe(0);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toContain(`/gbp/${endpoint}/`);
      expect(textOf(result)).not.toContain("confirmation_required");
    });
  }
});

describe("clients without elicitation get a preview and an argument-bound token", () => {
  test("preview first, then the identical call plus token performs the action once", async () => {
    const client = await connect("normal");
    const first: any = await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: DELETE_POST });
    const preview = payload(first);
    expect(preview).toMatchObject({ confirmation_required: true, changed: false, tool: "manageLocalFalconGbpPosts", operation: "DELETE_POST", expires_in_seconds: 600 });
    expect(preview.summary).toContain("post-1");
    expect(preview.warning).toContain("cannot be recovered");
    expect(preview.details).toEqual({ placeId: PLACE, postId: "post-1" });
    expect(preview.confirmationToken).toMatch(/^[A-Za-z0-9_-]{48}$/);
    expect(preview.instructions).toContain("Never approve on the user's behalf");
    expect(preview.success).toBeUndefined();
    expect(first.isError).toBeUndefined();
    expect(requests).toHaveLength(0);

    const second: any = await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: { ...DELETE_POST, confirmationToken: preview.confirmationToken } });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain("/gbp/delete-post/");
    expect(requests[0].fields.confirm).toBe("DELETE_POST");
    expect(payload(second)).toEqual({ success: true });

    // Single use: the same token again is refused and re-previewed.
    const third = payload(await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: { ...DELETE_POST, confirmationToken: preview.confirmationToken } }));
    expect(third.confirmation_required).toBe(true);
    expect(third.previous_token).toBe("used");
    // The first call may have reached Google, so the note must not deny it.
    expect(third.note).toContain("may have taken effect");
    expect(third.note).not.toMatch(/nothing/i);
    expect(third.confirmationToken).not.toBe(preview.confirmationToken);
    expect(requests).toHaveLength(1);
  });

  test("a token issued for different arguments is refused; the fresh one is bound to the new arguments", async () => {
    const client = await connect("normal");
    const preview = payload(await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: DELETE_POST }));
    const altered = { ...DELETE_POST, postId: "post-2" };
    const mismatch = payload(await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: { ...altered, confirmationToken: preview.confirmationToken } }));
    expect(mismatch.previous_token).toBe("mismatch");
    expect(mismatch.details.postId).toBe("post-2");
    expect(requests).toHaveLength(0);
    expect(mismatch.note).toContain("This call changed nothing");
    await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: { ...altered, confirmationToken: mismatch.confirmationToken } });
    expect(requests).toHaveLength(1);
    expect(requests[0].fields.post_id).toBe("post-2");
    // The refusal did not use up the first token: it still approves what it was issued for.
    await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: { ...DELETE_POST, confirmationToken: preview.confirmationToken } });
    expect(requests).toHaveLength(2);
    expect(requests[1].fields.post_id).toBe("post-1");
  });

  // Clients reconnect between the preview and the approval, so the approving
  // call often arrives on a session that never saw the preview.
  describe("approval from another session", () => {
    const services = Array.from({ length: 52 }, (_, i) => ({ name: `Service ${i}`, description: `Description of service ${i}` }));
    const REPLACE = { name: "manageLocalFalconGbpServices", arguments: { action: "replace", placeId: PLACE, services } };
    const approve = (confirmationToken: string) => ({ ...REPLACE, arguments: { ...REPLACE.arguments, confirmationToken } });

    test("the same account's token replaces all 52 services, once", async () => {
      const preview = payload(await (await connect("normal")).callTool(REPLACE));
      expect(requests).toHaveLength(0);
      const second: any = await (await connect("normal")).callTool(approve(preview.confirmationToken));
      expect(payload(second)).toEqual({ success: true });
      expect(requests).toHaveLength(1);
      expect(requests[0].fields.confirm).toBe("REPLACE_SERVICES");
      expect(requests[0].fields["services[51][name]"]).toBe("Service 51");
      expect(requests[0].fields["services[51][description]"]).toBe("Description of service 51");

      const again = payload(await (await connect("normal")).callTool(approve(preview.confirmationToken)));
      expect(again.previous_token).toBe("used");
      expect(requests).toHaveLength(1);
    });

    test("another account's token is refused", async () => {
      const preview = payload(await (await connect("normal")).callTool(REPLACE));
      const other = payload(await (await connect("normal", undefined, "other-account")).callTool(approve(preview.confirmationToken)));
      expect(other.previous_token).toBe("unknown");
      expect(requests).toHaveLength(0);
    });
  });

  test("null, empty and omitted optional arguments hash identically", async () => {
    const client = await connect("normal");
    const preview = payload(await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: { ...DELETE_POST, language: null, summary: "" } }));
    await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: { ...DELETE_POST, confirmationToken: preview.confirmationToken } });
    expect(requests).toHaveLength(1);
  });

  for (const { name, args, operation, endpoint } of GATED) {
    test(`${operation} via ${name} is gated and sends the API's literal token only after approval`, async () => {
      const client = await connect("normal");
      const preview = payload(await client.callTool({ name, arguments: args }));
      expect(preview.operation).toBe(operation);
      expect(preview.confirmation_required).toBe(true);
      expect(requests).toHaveLength(0);
      await client.callTool({ name, arguments: { ...args, confirmationToken: preview.confirmationToken } });
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toContain(`/gbp/${endpoint}/`);
      expect(requests[0].fields.confirm).toBe(operation);
    });
  }

  for (const { label, args, endpoint, summary, warning, sent } of WIPES) {
    test(`${label} is gated: a preview first, then the identical call plus the token sends one request`, async () => {
      const client = await connect("normal");
      const first: any = await client.callTool({ name: "updateLocalFalconGbpProfile", arguments: args });
      const preview = payload(first);
      expect(preview).toMatchObject({ confirmation_required: true, changed: false, tool: "updateLocalFalconGbpProfile", operation: "CLEAR_OR_REPLACE_FIELDS" });
      expect(preview.summary).toContain(summary);
      expect(preview.warning).toContain("A cleared field is emptied. A replaced field keeps only what is sent in this call; anything else in it is removed.");
      for (const fragment of warning ?? []) expect(preview.warning).toContain(fragment);
      expect(preview.details).toMatchObject({ placeId: PLACE, action: args.action });
      expect(first.isError).toBeUndefined();
      expect(requests).toHaveLength(0);

      const second: any = await client.callTool({ name: "updateLocalFalconGbpProfile", arguments: { ...args, confirmationToken: preview.confirmationToken } });
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toContain(`/gbp/${endpoint}/`);
      expect(requests[0].fields).toMatchObject(sent);
      expect(requests[0].fields.confirm).toBeUndefined();
      expect(payload(second)).toEqual({ success: true });
    });
  }

  test("a token for one clear cannot release a different clear or replace", async () => {
    const client = await connect("normal");
    const preview = payload(await client.callTool({ name: "updateLocalFalconGbpProfile", arguments: { action: "details", placeId: PLACE, clear: "labels" } }));
    const widened = payload(await client.callTool({ name: "updateLocalFalconGbpProfile", arguments: { action: "details", placeId: PLACE, clear: "labels, serviceItems", confirmationToken: preview.confirmationToken } }));
    expect(widened.previous_token).toBe("mismatch");
    expect(widened.summary).toContain("labels, serviceItems");
    expect(requests).toHaveLength(0);
  });

  test("the ChatGPT profile passes every clear and replace preview through with no isError", async () => {
    const client = await connect("chatgpt");
    for (const { label, args, summary } of WIPES) {
      const first: any = await client.callTool({ name: "updateLocalFalconGbpProfile", arguments: args });
      const preview = payload(first);
      expect(preview.confirmation_required, label).toBe(true);
      expect(preview.operation, label).toBe("CLEAR_OR_REPLACE_FIELDS");
      expect(preview.summary, label).toContain(summary);
      expect(first.isError, label).toBeUndefined();
      expect(`${preview.summary} ${preview.warning}`, label).not.toMatch(/purchas|upgrade|pricing|checkout|recharge|\bplan/i);
    }
    expect(requests).toHaveLength(0);
    const cleared = WIPES[0];
    const preview = payload(await client.callTool({ name: "updateLocalFalconGbpProfile", arguments: cleared.args }));
    const second: any = await client.callTool({ name: "updateLocalFalconGbpProfile", arguments: { ...cleared.args, confirmationToken: preview.confirmationToken } });
    expect(requests).toHaveLength(1);
    expect(requests[0].fields.clear).toBe("serviceItems");
    expect(second.isError).toBeUndefined();
  });

  test("the ChatGPT profile passes the preview through unchanged and completes the token path", async () => {
    const client = await connect("chatgpt");
    const first: any = await client.callTool({ name: "updateLocalFalconGbpProfile", arguments: GATED[6].args });
    const preview = payload(first);
    expect(preview.confirmation_required).toBe(true);
    expect(preview.operation).toBe("SET_ATTRIBUTES");
    expect(preview.warning).toContain("issue #40");
    expect(first.isError).toBeUndefined();
    expect(requests).toHaveLength(0);
    const second: any = await client.callTool({ name: "updateLocalFalconGbpProfile", arguments: { ...GATED[6].args, confirmationToken: preview.confirmationToken } });
    expect(requests).toHaveLength(1);
    expect(requests[0].fields.confirm).toBe("SET_ATTRIBUTES");
    expect(second.isError).toBeUndefined();
  });
});

describe("tool surface is unchanged apart from the token parameter", () => {
  test("63/60 tools, every write tool accepts confirmationToken, annotations intact", async () => {
    const normal = (await (await connect("normal")).listTools()).tools;
    const chatgpt = (await (await connect("chatgpt")).listTools()).tools;
    expect(normal).toHaveLength(63);
    expect(chatgpt).toHaveLength(60);
    for (const tools of [normal, chatgpt]) {
      for (const name of WRITE_TOOLS) {
        const tool = tools.find(t => t.name === name)!;
        expect(tool, name).toBeDefined();
        expect((tool.inputSchema.properties as any).confirmationToken).toBeDefined();
        expect(tool.inputSchema.required ?? []).not.toContain("confirmationToken");
        expect(tool.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true, destructiveHint: true });
        expect(tool.description).toContain("approval");
      }
    }
  });
});

describe("gate internals", () => {
  function fakeServer(capabilities: unknown, elicitInput?: (...args: any[]) => any): GateServer {
    return {
      server: {
        getClientCapabilities: () => capabilities,
        elicitInput: elicitInput ?? (async () => { throw new Error("elicitInput must not be called"); }),
      },
    } as unknown as GateServer;
  }
  const request = (extra: Record<string, unknown> = {}) => ({
    tool: "manageLocalFalconGbpPosts", operation: "DELETE_POST" as GbpConfirmOperation, args: { ...DELETE_POST, ...extra }, apiKey: "test-only",
  });
  const tokenOf = (outcome: any) => JSON.parse(outcome.result.content[0].text).confirmationToken as string;
  const reasonOf = (outcome: any) => JSON.parse(outcome.result.content[0].text).previous_token as string;

  test("tokens expire after the TTL", async () => {
    let clock = 1_000_000;
    const gate = createGbpConfirmationGate(fakeServer(undefined), { now: () => clock, tokenTtlMs: 5_000 });
    const token = tokenOf(await gate.confirm(request()));
    clock += 5_001;
    const late = await gate.confirm(request({ confirmationToken: token }));
    expect(late.approved).toBe(false);
    expect(reasonOf(late)).toBe("expired");
    const fresh = await gate.confirm(request({ confirmationToken: tokenOf(late) }));
    expect(fresh.approved).toBe(true);
  });

  test("any altered byte of a token is refused, and so is a malformed one", async () => {
    const gate = createGbpConfirmationGate(fakeServer(undefined));
    const token = tokenOf(await gate.confirm(request()));
    const raw = Buffer.from(token, "base64url");
    expect(raw).toHaveLength(36);
    for (let i = 0; i < raw.length; i++) {
      const altered = Buffer.from(raw);
      altered[i] ^= 1;
      const outcome = await gate.confirm(request({ confirmationToken: altered.toString("base64url") }));
      expect(outcome.approved, `byte ${i}`).toBe(false);
      // The last 16 bytes sign the arguments, the rest the token itself.
      expect(reasonOf(outcome), `byte ${i}`).toBe(i < 20 ? "unknown" : "mismatch");
    }
    for (const malformed of ["deadbeef", token.slice(1), `${token}A`, `${token.slice(0, 47)}=`]) {
      expect(reasonOf(await gate.confirm(request({ confirmationToken: malformed })))).toBe("unknown");
    }
    expect((await gate.confirm(request({ confirmationToken: token }))).approved).toBe(true);
  });

  test("a token is bound to its operation", async () => {
    const gate = createGbpConfirmationGate(fakeServer(undefined));
    const token = tokenOf(await gate.confirm(request()));
    const other = await gate.confirm({ ...request({ confirmationToken: token }), operation: "DELETE_MEDIA" });
    expect(reasonOf(other)).toBe("mismatch");
  });

  test("two simultaneous approvals with one token release one call", async () => {
    const gate = createGbpConfirmationGate(fakeServer(undefined));
    const token = tokenOf(await gate.confirm(request()));
    const outcomes = await Promise.all([1, 2].map(() => gate.confirm(request({ confirmationToken: token }))));
    expect(outcomes.filter((outcome) => outcome.approved)).toHaveLength(1);
  });

  test("a token survives a restart only under a stable secret", async () => {
    const before = process.env.OAUTH_REFRESH_TOKEN_SECRET;
    const redeemAfterRestart = async () => {
      const token = tokenOf(await createGbpConfirmationGate(fakeServer(undefined)).confirm(request()));
      resetConfirmationTokenState();
      return createGbpConfirmationGate(fakeServer(undefined)).confirm(request({ confirmationToken: token }));
    };
    try {
      process.env.OAUTH_REFRESH_TOKEN_SECRET = "a-stable-secret-for-this-test-only";
      expect((await redeemAfterRestart()).approved).toBe(true);
      delete process.env.OAUTH_REFRESH_TOKEN_SECRET;
      expect(reasonOf(await redeemAfterRestart())).toBe("unknown");
    } finally {
      if (before === undefined) delete process.env.OAUTH_REFRESH_TOKEN_SECRET;
      else process.env.OAUTH_REFRESH_TOKEN_SECRET = before;
      resetConfirmationTokenState();
    }
  });

  test("a pre-aborted request is cancelled without prompting or minting", async () => {
    let calls = 0;
    const gate = createGbpConfirmationGate(fakeServer({ elicitation: { form: {} } }, async () => { calls++; return accept(); }));
    const controller = new AbortController();
    controller.abort();
    const outcome: any = await gate.confirm({ ...request(), signal: controller.signal });
    expect(outcome.approved).toBe(false);
    expect(outcome.result.content[0].text).toBe(CANCELLED_TEXT);
    expect(calls).toBe(0);
  });

  test("elicitation is passed the timeout and signal, and an accept with confirm=true approves", async () => {
    let received: any;
    const controller = new AbortController();
    const gate = createGbpConfirmationGate(
      fakeServer({ elicitation: { form: {} } }, async (params: any, options: any) => { received = { params, options }; return accept(); }),
      { elicitTimeoutMs: 4321 },
    );
    const outcome = await gate.confirm({ ...request(), signal: controller.signal });
    expect(outcome.approved).toBe(true);
    expect(received.options).toEqual({ timeout: 4321, signal: controller.signal });
    expect(received.params.requestedSchema.properties.confirm.default).toBe(false);
  });

  test("a timed-out or failed dialog is reported on the fallback preview, whose token then works", async () => {
    const timedOut = createGbpConfirmationGate(
      fakeServer({ elicitation: { form: {} } }, async () => { throw new McpError(ErrorCode.RequestTimeout, "Request timed out"); }),
      { elicitTimeoutMs: 10 },
    );
    const late: any = await timedOut.confirm(request());
    expect(late.approved).toBe(false);
    expect(JSON.parse(late.result.content[0].text)).toMatchObject({ confirmation_required: true, approval_prompt: "timed_out" });
    const failed = createGbpConfirmationGate(fakeServer({ elicitation: { form: {} } }, async () => { throw new Error("boom"); }));
    const broken: any = await failed.confirm(request());
    expect(JSON.parse(broken.result.content[0].text)).toMatchObject({ confirmation_required: true, approval_prompt: "failed" });
    expect((await failed.confirm(request({ confirmationToken: tokenOf(broken) }))).approved).toBe(true);
  });

  test("the dialog timeout is short on remote transports, longer locally, and env-overridable", async () => {
    const seen: number[] = [];
    const server = fakeServer({ elicitation: { form: {} } }, async (_params: any, options: any) => { seen.push(options.timeout); return accept(); });
    const gate = createGbpConfirmationGate(server);
    await gate.confirm(request());
    expect(seen.at(-1)).toBe(DEFAULT_LOCAL_ELICIT_TIMEOUT_MS);
    (server.server as any).transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await gate.confirm(request());
    expect(seen.at(-1)).toBe(DEFAULT_REMOTE_ELICIT_TIMEOUT_MS);
    process.env.GBP_CONFIRM_TIMEOUT_MS = "777";
    await gate.confirm(request());
    expect(seen.at(-1)).toBe(777);
    expect(DEFAULT_REMOTE_ELICIT_TIMEOUT_MS).toBeLessThan(DEFAULT_LOCAL_ELICIT_TIMEOUT_MS);
    expect(isRemoteTransport(undefined)).toBe(false);
    expect(isRemoteTransport(InMemoryTransport.createLinkedPair()[1])).toBe(false);
  });

  test("stableStringify sorts keys, keeps array order and drops null/undefined/empty at every depth", () => {
    expect(stableStringify({ b: 1, a: [1, null, "", { z: null, y: "", x: 0 }], c: undefined })).toBe('{"a":[1,{"x":0}],"b":1}');
    // A container emptied by stripping puts nothing on the wire, so it hashes as absent.
    expect(stableStringify({ keep: 1, a: { b: { c: "" } }, list: [null, ""], bare: {} })).toBe('{"keep":1}');
    expect(stableStringify({ tool: "t", args: { callToAction: { url: "" } } })).toBe(stableStringify({ tool: "t", args: {} }));
    expect(stableStringify("")).toBe("null");
    expect(stableStringify([3, 1, 2])).toBe("[3,1,2]");
    expect(stableStringify({ flag: false, zero: 0 })).toBe('{"flag":false,"zero":0}');
  });

  test("profileFieldWipe reads the clear and replace lists on details and hours only", () => {
    const cases: Array<[Record<string, unknown>, { clear: string[]; replace: string[] } | undefined]> = [
      [{ action: "details", clear: "serviceItems" }, { clear: ["serviceItems"], replace: [] }],
      [{ action: "details", replace: "categories, serviceItems" }, { clear: [], replace: ["categories", "serviceItems"] }],
      [{ action: "details", clear: " labels ,, labels ", replace: "phoneNumbers" }, { clear: ["labels"], replace: ["phoneNumbers"] }],
      [{ action: "hours", clear: "regular,special" }, { clear: ["regular", "special"], replace: [] }],
      [{ action: "hours", replace: " special " }, { clear: [], replace: ["special"] }],
      [{ action: "details", updates: { title: "x" } }, undefined],
      [{ action: "details", clear: "", replace: " , " }, undefined],
      [{ action: "details", clear: null, replace: undefined }, undefined],
      [{ action: "hours", regular: REGULAR }, undefined],
      [{ action: "status", clear: "serviceItems" }, undefined],
      [{ action: "attributes", replace: "serviceItems" }, undefined],
      [{ clear: "serviceItems" }, undefined],
    ];
    for (const [args, expected] of cases) expect(profileFieldWipe(args), JSON.stringify(args)).toEqual(expected as any);
  });

  test("every operation is described from its arguments with an irreversibility warning", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ name: `Service ${i + 1}` }));
    const cases: Array<[GbpConfirmOperation, Record<string, unknown>, string[]]> = [
      ["DELETE_POST", { placeId: PLACE, postId: "post-1" }, ["post-1", PLACE]],
      ["DELETE_MEDIA", { placeId: PLACE, mediaId: "media-1" }, ["media-1"]],
      ["DELETE_REPLY", { placeId: PLACE, reviewId: "review-1" }, ["review-1", "publicly"]],
      ["DELETE_LINK", { placeId: PLACE, linkId: "link-1" }, ["link-1"]],
      ["REPLACE_SERVICES", { placeId: PLACE, services: many }, ["12 service(s)", "Service 10", "+2 more"]],
      ["CLOSED_PERMANENTLY", { placeId: PLACE, status: "CLOSED_PERMANENTLY" }, ["CLOSED_PERMANENTLY"]],
      ["SET_ATTRIBUTES", { placeId: PLACE, attributes: [{ name: "has_wifi", values: [true] }, { name: "url_menu", uris: ["https://x.test/menu"] }] }, ["2 attribute(s)", "has_wifi =true", "url_menu uris=https://x.test/menu"]],
    ];
    for (const [operation, args, expected] of cases) {
      const description = describeGbpOperation(operation, args);
      for (const fragment of expected) expect(description.summary, operation).toContain(fragment);
      expect(description.warning.length, operation).toBeGreaterThan(10);
      expect(description.details.placeId).toBe(PLACE);
    }
    const wipes: Array<[Record<string, unknown>, string[], string[]]> = [
      [{ action: "details", placeId: PLACE, clear: "serviceItems" }, [`${ERASE}serviceItems.`], ["This is the ENTIRE service list."]],
      [{ action: "details", placeId: PLACE, updates: { categories: CATEGORIES, serviceItems: SERVICE_ITEMS }, replace: "categories, serviceItems" }, [`${REPLACE}categories, serviceItems.`], ["This is the ENTIRE service list.", "This changes the profile's categories."]],
      [{ action: "hours", placeId: PLACE, special: SPECIAL, clear: "regular", replace: "special" }, [`${ERASE}regular hours.`, `${REPLACE}special hours.`], []],
    ];
    for (const [args, summary, warning] of wipes) {
      const description = describeGbpOperation("CLEAR_OR_REPLACE_FIELDS", args);
      for (const fragment of summary) expect(description.summary).toContain(fragment);
      expect(description.warning).toStartWith("A cleared field is emptied. A replaced field keeps only what is sent in this call; anything else in it is removed.");
      for (const fragment of warning) expect(description.warning).toContain(fragment);
      expect(description.details.placeId).toBe(PLACE);
      expect(description.details.action).toBe(args.action);
    }
    expect(describeGbpOperation("CLEAR_OR_REPLACE_FIELDS", { action: "details", placeId: PLACE, clear: "labels" }).warning).not.toMatch(/service list|categories/);
    expect(describeGbpOperation("CLEAR_OR_REPLACE_FIELDS", wipes[1][0]).details).toEqual({
      placeId: PLACE, action: "details", clear: [], replace: ["categories", "serviceItems"],
      values: { categories: CATEGORIES, serviceItems: SERVICE_ITEMS },
    });
    expect(describeGbpOperation("CLEAR_OR_REPLACE_FIELDS", wipes[2][0]).details).toEqual({
      placeId: PLACE, action: "hours", clear: ["regular"], replace: ["special"], values: { special: SPECIAL },
    });
    // Ordinary edits riding in the same call are named, so the approval covers what is sent.
    expect(describeGbpOperation("CLEAR_OR_REPLACE_FIELDS", { action: "details", placeId: PLACE, updates: { title: "New name", categories: CATEGORIES }, clear: "labels", replace: "categories" }).summary)
      .toBe(`${ERASE}labels. ${REPLACE}categories. The same call also updates: title.`);
    expect(describeGbpOperation("CLEAR_OR_REPLACE_FIELDS", { action: "hours", placeId: PLACE, regular: REGULAR, clear: "special" }).summary)
      .toBe(`${ERASE}special hours. The same call also updates: regular hours.`);
    // A value that puts nothing on the wire is not announced as an update.
    expect(describeGbpOperation("CLEAR_OR_REPLACE_FIELDS", { action: "hours", placeId: PLACE, regular: [], special: null, clear: "special" }).summary)
      .toBe(`${ERASE}special hours.`);
    expect(describeGbpOperation("REPLACE_SERVICES", { placeId: PLACE, services: many }).summary).not.toContain("Service 11");
    expect(describeGbpOperation("SET_ATTRIBUTES", { placeId: PLACE, attributes: [] }).warning).toContain("issue #40");
  });
});

// A client whose stored copy of the tool inputs has no confirmationToken cannot
// take the token path: its own tooling refuses the field before the call leaves.
// For the request sources named in GBP_REPEAT_CONFIRM_SOURCES (default: muse)
// the identical call, sent again after the preview, is the approval.
describe("clients that cannot send the token confirm by repeating the call", () => {
  function fakeServer(capabilities: unknown, elicitInput?: (...args: any[]) => any): GateServer {
    return {
      server: {
        getClientCapabilities: () => capabilities,
        elicitInput: elicitInput ?? (async () => { throw new Error("elicitInput must not be called"); }),
      },
    } as unknown as GateServer;
  }
  const request = (extra: Record<string, unknown> = {}, apiKey = "test-only") => ({
    tool: "manageLocalFalconGbpPosts", operation: "DELETE_POST" as GbpConfirmOperation, args: { ...DELETE_POST, ...extra }, apiKey,
  });
  const bodyOf = (outcome: any) => JSON.parse(outcome.result.content[0].text);
  function repeatGate(start = 1_000_000) {
    const clock = { now: start };
    const gate = createGbpConfirmationGate(fakeServer(undefined), { now: () => clock.now, repeatConfirms: true });
    return { gate, clock };
  }

  test("the first call previews without a token and says how to confirm", async () => {
    const { gate } = repeatGate();
    const first = await gate.confirm(request());
    expect(first.approved).toBe(false);
    const preview = bodyOf(first);
    expect(preview).toMatchObject({
      confirmation_required: true, changed: false, tool: "manageLocalFalconGbpPosts", operation: "DELETE_POST",
      confirm_by: "repeat_call", expires_in_seconds: 600, instructions: REPEAT_INSTRUCTIONS,
    });
    expect(preview.summary).toContain("post-1");
    expect(preview.warning).toContain("cannot be recovered");
    expect(preview.details).toEqual({ placeId: PLACE, postId: "post-1" });
    expect("confirmationToken" in preview).toBe(false);
    expect(preview.success).toBeUndefined();
    expect((first as any).result.isError).toBeUndefined();
    expect(REPEAT_INSTRUCTIONS).toBe("Show the summary and warning to the user. If they say yes, call this tool again with exactly the same arguments; that second call makes the change. Do not call again unless they say yes.");
  });

  test("the identical call again approves once; a third call previews again and says the change may be done", async () => {
    const { gate, clock } = repeatGate();
    await gate.confirm(request());
    clock.now += 10_000;
    expect(await gate.confirm(request())).toEqual({ approved: true, via: "repeat" });
    // A duplicate or retry of the approved call, even at once: not a second change.
    const third = await gate.confirm(request());
    expect(third.approved).toBe(false);
    expect(bodyOf(third)).toMatchObject({ confirmation_required: true, changed: false, confirm_by: "repeat_call", note: REPEAT_ALREADY_APPROVED_NOTE });
    expect(REPEAT_ALREADY_APPROVED_NOTE).toContain("may already have taken effect");
    // Still too soon after that fresh preview.
    clock.now += 1_000;
    expect(bodyOf(await gate.confirm(request())).note).toBe(REPEAT_TOO_SOON_NOTE);
    // A deliberate second round is possible, and is flagged the same way afterwards.
    clock.now += 10_000;
    expect(await gate.confirm(request())).toEqual({ approved: true, via: "repeat" });
    clock.now += 10_000;
    expect(bodyOf(await gate.confirm(request())).note).toBe(REPEAT_ALREADY_APPROVED_NOTE);
  });

  test("the already-approved note lapses with the preview window and is said once", async () => {
    const { gate, clock } = repeatGate();
    await gate.confirm(request());
    clock.now += 10_000;
    await gate.confirm(request());
    clock.now += 10 * 60_000;
    expect(bodyOf(await gate.confirm(request())).note).toBeUndefined();
  });

  test("two identical calls arriving together release one change", async () => {
    const { gate, clock } = repeatGate();
    await gate.confirm(request());
    clock.now += 10_000;
    const outcomes = await Promise.all([1, 2].map(() => gate.confirm(request())));
    expect(outcomes.filter((outcome) => outcome.approved)).toHaveLength(1);
    // And two arriving together with nothing pending: a preview and a too-soon, no change.
    const other = await Promise.all([1, 2].map(() => gate.confirm(request({ postId: "post-9" }))));
    expect(other.filter((outcome) => outcome.approved)).toHaveLength(0);
    expect(bodyOf(other[1]).note).toBe(REPEAT_TOO_SOON_NOTE);
  });

  test("a preview waiting for a repeat never approves on a gate without the option, and the reverse", async () => {
    const { gate, clock } = repeatGate();
    const tokenGate = createGbpConfirmationGate(fakeServer(undefined), { now: () => clock.now });
    await gate.confirm(request());
    clock.now += 10_000;
    const onTokenGate = await tokenGate.confirm(request());
    expect(onTokenGate.approved).toBe(false);
    expect(bodyOf(onTokenGate).confirmationToken).toMatch(/^[A-Za-z0-9_-]{48}$/);
    clock.now += 10_000;
    expect((await tokenGate.confirm(request())).approved).toBe(false);
    // A preview issued by the token gate is not something a repeat can confirm.
    const fresh = { postId: "post-7" };
    await tokenGate.confirm(request(fresh));
    clock.now += 10_000;
    const firstOnRepeatGate = await gate.confirm(request(fresh));
    expect(firstOnRepeatGate.approved).toBe(false);
    expect(bodyOf(firstOnRepeatGate).confirm_by).toBe("repeat_call");
  });

  test("an approval by token clears the preview that was waiting for a repeat", async () => {
    const { gate, clock } = repeatGate();
    await gate.confirm(request());
    clock.now += 10_000;
    const tokenPreview = await gate.confirm(request({ confirmationToken: "A".repeat(48) }));
    const token = bodyOf(tokenPreview).confirmationToken as string;
    expect(await gate.confirm(request({ confirmationToken: token }))).toEqual({ approved: true, via: "token" });
    clock.now += 10_000;
    expect((await gate.confirm(request())).approved).toBe(false);
  });

  test("an approval by dialog on another session clears it too", async () => {
    const { gate, clock } = repeatGate();
    const dialogGate = createGbpConfirmationGate(
      fakeServer({ elicitation: { form: {} } }, async () => ({ action: "accept", content: { confirm: true } })),
      { now: () => clock.now, repeatConfirms: true },
    );
    await gate.confirm(request());
    clock.now += 10_000;
    expect(await dialogGate.confirm(request())).toEqual({ approved: true, via: "dialog" });
    clock.now += 10_000;
    expect((await gate.confirm(request())).approved).toBe(false);
  });

  test("a declined dialog leaves a waiting preview in place and approves nothing", async () => {
    const { gate, clock } = repeatGate();
    const dialogGate = createGbpConfirmationGate(
      fakeServer({ elicitation: { form: {} } }, async () => ({ action: "decline" })),
      { now: () => clock.now, repeatConfirms: true },
    );
    const declined = await dialogGate.confirm(request());
    expect(declined.approved).toBe(false);
    expect((declined as any).result.content[0].text).toBe(CANCELLED_TEXT);
    clock.now += 10_000;
    // The dialog gate never started a repeat preview, so this is a first call.
    expect((await gate.confirm(request())).approved).toBe(false);
  });

  test("a client whose dialog goes unanswered gets the token preview, never the repeat rule", async () => {
    let clock = 1_000_000;
    const timedOut = async () => { throw new McpError(ErrorCode.RequestTimeout, "Request timed out"); };
    const gate = createGbpConfirmationGate(fakeServer({ elicitation: { form: {} } }, timedOut), { now: () => clock, repeatConfirms: true, elicitTimeoutMs: 50 });
    for (let attempt = 0; attempt < 3; attempt++) {
      const outcome = await gate.confirm(request());
      expect(outcome.approved, `attempt ${attempt}`).toBe(false);
      expect(bodyOf(outcome)).toMatchObject({ confirmation_required: true, changed: false, approval_prompt: "timed_out" });
      expect(bodyOf(outcome).confirmationToken).toMatch(/^[A-Za-z0-9_-]{48}$/);
      expect(bodyOf(outcome).confirm_by).toBeUndefined();
      clock += 10_000;
    }
  });

  test("a call that differs by one value is not approved, and the original pair still confirms", async () => {
    const { gate, clock } = repeatGate();
    await gate.confirm(request());
    clock.now += 10_000;
    const other = await gate.confirm(request({ postId: "post-2" }));
    expect(other.approved).toBe(false);
    expect(bodyOf(other).details.postId).toBe("post-2");
    expect((await gate.confirm({ ...request(), operation: "DELETE_MEDIA" })).approved).toBe(false);
    expect((await gate.confirm({ ...request(), tool: "manageLocalFalconGbpMedia" })).approved).toBe(false);
    expect(await gate.confirm(request())).toEqual({ approved: true, via: "repeat" });
  });

  test("the same arguments from another account are not approved", async () => {
    const { gate, clock } = repeatGate();
    await gate.confirm(request());
    clock.now += 10_000;
    expect((await gate.confirm(request({}, "another-account"))).approved).toBe(false);
    clock.now += 10_000;
    expect((await gate.confirm(request())).approved).toBe(true);
  });

  test("a repeat that arrives too soon is refused and restarts the wait", async () => {
    const { gate, clock } = repeatGate();
    await gate.confirm(request());
    clock.now += 1_000;
    const early = await gate.confirm(request());
    expect(early.approved).toBe(false);
    expect(bodyOf(early)).toMatchObject({ confirmation_required: true, changed: false, confirm_by: "repeat_call", note: REPEAT_TOO_SOON_NOTE });
    clock.now += REPEAT_MIN_GAP_MS - 500;
    expect((await gate.confirm(request())).approved).toBe(false);
    clock.now += REPEAT_MIN_GAP_MS;
    expect(await gate.confirm(request())).toEqual({ approved: true, via: "repeat" });
    expect(REPEAT_MIN_GAP_MS).toBe(3_000);
  });

  test("a repeat after the preview expired previews again", async () => {
    const { gate, clock } = repeatGate();
    await gate.confirm(request());
    clock.now += 10 * 60_000 + 1_000;
    const late = await gate.confirm(request());
    expect(late.approved).toBe(false);
    expect(bodyOf(late).note).toBeUndefined();
    clock.now += 10_000;
    expect((await gate.confirm(request())).approved).toBe(true);
  });

  test("the preview lasts up to, not including, ten minutes", async () => {
    const lastMoment = repeatGate();
    await lastMoment.gate.confirm(request());
    lastMoment.clock.now += 10 * 60_000 - 1;
    expect((await lastMoment.gate.confirm(request())).approved).toBe(true);
    const onTheDot = repeatGate();
    await onTheDot.gate.confirm(request({ postId: "post-3" }));
    onTheDot.clock.now += 10 * 60_000;
    expect((await onTheDot.gate.confirm(request({ postId: "post-3" }))).approved).toBe(false);
  });

  test("a too-soon repeat restarts the ten minutes as well as the wait", async () => {
    const { gate, clock } = repeatGate();
    await gate.confirm(request());
    clock.now += 1_000;
    const early = await gate.confirm(request());
    expect(bodyOf(early)).toMatchObject({ note: REPEAT_TOO_SOON_NOTE, expires_in_seconds: 600 });
    clock.now += 10 * 60_000 - 500;
    expect((await gate.confirm(request())).approved).toBe(true);
  });

  test("a clock that steps backwards only lengthens the wait", async () => {
    const { gate, clock } = repeatGate();
    await gate.confirm(request());
    clock.now -= 60_000;
    expect(bodyOf(await gate.confirm(request())).note).toBe(REPEAT_TOO_SOON_NOTE);
    clock.now += REPEAT_MIN_GAP_MS;
    expect((await gate.confirm(request())).approved).toBe(true);
  });

  test("a blank token counts as no token, as it does for the argument hash", async () => {
    const { gate, clock } = repeatGate();
    const first = await gate.confirm(request({ confirmationToken: "   " }));
    expect(bodyOf(first).confirm_by).toBe("repeat_call");
    clock.now += 10_000;
    expect(await gate.confirm(request({ confirmationToken: "" }))).toEqual({ approved: true, via: "repeat" });
  });

  test("an expired or mismatched token on a repeat gate is refused on the token path", async () => {
    const { gate, clock } = repeatGate();
    const tokenGate = createGbpConfirmationGate(fakeServer(undefined), { now: () => clock.now });
    const token = bodyOf(await tokenGate.confirm(request())).confirmationToken as string;
    await gate.confirm(request({ postId: "post-2" }));
    clock.now += 10_000;
    const mismatch = await gate.confirm(request({ postId: "post-2", confirmationToken: token }));
    expect(mismatch.approved).toBe(false);
    expect(bodyOf(mismatch).previous_token).toBe("mismatch");
    clock.now += 10 * 60_000;
    const expired = await gate.confirm(request({ confirmationToken: token }));
    expect(expired.approved).toBe(false);
    expect(bodyOf(expired).previous_token).toBe("expired");
  });

  test("values that put nothing on the wire do not break the match", async () => {
    const { gate, clock } = repeatGate();
    await gate.confirm({ ...request(), args: { action: "status", placeId: PLACE, status: "CLOSED_PERMANENTLY", openingDate: "" }, tool: "updateLocalFalconGbpProfile", operation: "CLOSED_PERMANENTLY" });
    clock.now += 10_000;
    const second = await gate.confirm({ ...request(), args: { action: "status", placeId: PLACE, status: "CLOSED_PERMANENTLY" }, tool: "updateLocalFalconGbpProfile", operation: "CLOSED_PERMANENTLY" });
    expect(second).toEqual({ approved: true, via: "repeat" });
  });

  test("a call that carries a token never falls through to the repeat rule", async () => {
    const { gate, clock } = repeatGate();
    await gate.confirm(request());
    clock.now += 10_000;
    const wrong = await gate.confirm(request({ confirmationToken: "A".repeat(48) }));
    expect(wrong.approved).toBe(false);
    expect(bodyOf(wrong).previous_token).toBe("unknown");
    expect(bodyOf(wrong).confirmationToken).toMatch(/^[A-Za-z0-9_-]{48}$/);
    // The refused token did not use up the pending approval.
    expect(await gate.confirm(request())).toEqual({ approved: true, via: "repeat" });
  });

  test("a valid token is still accepted, as before", async () => {
    const { gate, clock } = repeatGate();
    const tokenGate = createGbpConfirmationGate(fakeServer(undefined), { now: () => clock.now });
    const token = bodyOf(await tokenGate.confirm(request())).confirmationToken as string;
    expect(await gate.confirm(request({ confirmationToken: token }))).toEqual({ approved: true, via: "token" });
  });

  test("a client that can show the approval dialog gets the dialog, not the repeat rule", async () => {
    let asked = 0;
    const gate = createGbpConfirmationGate(
      fakeServer({ elicitation: { form: {} } }, async () => { asked++; return { action: "accept", content: { confirm: true } }; }),
      { repeatConfirms: true },
    );
    expect(await gate.confirm(request())).toEqual({ approved: true, via: "dialog" });
    expect(asked).toBe(1);
  });

  test("without the option, two identical calls are never an approval", async () => {
    let clock = 1_000_000;
    const gate = createGbpConfirmationGate(fakeServer(undefined), { now: () => clock });
    const first = await gate.confirm(request());
    clock += 10_000;
    const second = await gate.confirm(request());
    for (const outcome of [first, second]) {
      expect(outcome.approved).toBe(false);
      expect(bodyOf(outcome).confirmationToken).toMatch(/^[A-Za-z0-9_-]{48}$/);
      expect(bodyOf(outcome).confirm_by).toBeUndefined();
      expect(bodyOf(outcome).instructions).toContain("plus this confirmationToken");
    }
  });

  test("a restart forgets pending approvals: the next call previews again", async () => {
    const { gate, clock } = repeatGate();
    await gate.confirm(request());
    resetConfirmationTokenState();
    clock.now += 10_000;
    expect((await gate.confirm(request())).approved).toBe(false);
  });

  test("which request sources confirm by repeating", () => {
    expect(repeatConfirmsFor("muse", {})).toBe(true);
    expect(repeatConfirmsFor("chatgpt", {})).toBe(false);
    expect(repeatConfirmsFor("claude", {})).toBe(false);
    expect(repeatConfirmsFor("unknown", {})).toBe(false);
    expect(repeatConfirmsFor("muse", { GBP_REPEAT_CONFIRM_SOURCES: "off" })).toBe(false);
    expect(repeatConfirmsFor("muse", { GBP_REPEAT_CONFIRM_SOURCES: " OFF " })).toBe(false);
    for (const off of ["none", "false", "0", "disabled", "False"]) {
      expect(repeatConfirmsFor("muse", { GBP_REPEAT_CONFIRM_SOURCES: off }), off).toBe(false);
      // A switch-off word never enables a client that happens to carry that name.
      expect(repeatConfirmsFor(off.toLowerCase(), { GBP_REPEAT_CONFIRM_SOURCES: off }), off).toBe(false);
    }
    expect(repeatConfirmsFor("muse-2", {})).toBe(false);
    expect(repeatConfirmsFor("MUSE", {})).toBe(true);
    expect(repeatConfirmsFor("grok", { GBP_REPEAT_CONFIRM_SOURCES: " Muse , grok " })).toBe(true);
    expect(repeatConfirmsFor("muse", { GBP_REPEAT_CONFIRM_SOURCES: " Muse , grok " })).toBe(true);
    expect(repeatConfirmsFor("muse", { GBP_REPEAT_CONFIRM_SOURCES: "" })).toBe(true);
    expect(repeatConfirmsFor("", { GBP_REPEAT_CONFIRM_SOURCES: "muse,," })).toBe(false);
  });

  test("a connection that names itself Muse, with no other signal, resolves to the muse request source", () => {
    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "Muse", version: "1.0.0" } } };
    const source = deriveRequestSource({ headers: {}, body: initialize });
    expect(source.value).toBe("muse");
    expect(repeatConfirmsFor(source.value, {})).toBe(true);
    // A recognised platform outranks the client name, so these do not confirm by repeating.
    for (const headers of [{ "user-agent": "openai-mcp/1.0.0" }, { origin: "https://claude.ai" }]) {
      expect(repeatConfirmsFor(deriveRequestSource({ headers, body: initialize }).value, {})).toBe(false);
    }
  });

  test("a session whose request source is on the list confirms by repeating, end to end", async () => {
    const client = await connect("normal", undefined, "test-only", "muse");
    const first: any = await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: DELETE_POST });
    expect(payload(first)).toMatchObject({ confirmation_required: true, changed: false, confirm_by: "repeat_call" });
    expect(first.isError).toBeUndefined();
    expect(requests).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, REPEAT_MIN_GAP_MS + 100));
    // Such a client opens a new session for every call.
    const second: any = await (await connect("normal", undefined, "test-only", "muse")).callTool({ name: "manageLocalFalconGbpPosts", arguments: DELETE_POST });
    expect(payload(second)).toEqual({ success: true });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain("/gbp/delete-post/");
    expect(requests[0].fields.confirm).toBe("DELETE_POST");
    expect(requests[0].fields.post_id).toBe("post-1");
  }, 10_000);

  for (const profile of ["normal", "chatgpt"] as const) {
    test(`a ${profile === "chatgpt" ? "ChatGPT" : "Claude"} session still needs the token, however often it repeats`, async () => {
      const client = await connect(profile);
      const first = payload(await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: DELETE_POST }));
      await new Promise((resolve) => setTimeout(resolve, REPEAT_MIN_GAP_MS + 100));
      const second = payload(await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: DELETE_POST }));
      for (const preview of [first, second]) {
        expect(preview.confirmation_required).toBe(true);
        expect(preview.confirmationToken).toMatch(/^[A-Za-z0-9_-]{48}$/);
        expect(preview.confirm_by).toBeUndefined();
      }
      expect(requests).toHaveLength(0);
    }, 10_000);
  }

  test("the setting GBP_REPEAT_CONFIRM_SOURCES=off returns a listed source to the token path", async () => {
    process.env.GBP_REPEAT_CONFIRM_SOURCES = "off";
    const client = await connect("normal", undefined, "test-only", "muse");
    const preview = payload(await client.callTool({ name: "manageLocalFalconGbpPosts", arguments: DELETE_POST }));
    expect(preview.confirmationToken).toMatch(/^[A-Za-z0-9_-]{48}$/);
    expect(preview.confirm_by).toBeUndefined();
  });

  test("each decision is recorded with how it was approved", async () => {
    const events: Array<Record<string, unknown>> = [];
    setRecorderForTests({ ...NOOP_RECORDER, active: true, event: (kind: string, _session: unknown, data: Record<string, unknown>) => { if (kind === "gbp_confirm") events.push(data); } } as any);
    const { gate, clock } = repeatGate();
    const recorded = recordGbpGate(gate, () => "session-1");
    await recorded.confirm(request());
    clock.now += 10_000;
    await recorded.confirm(request());
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ tool: "manageLocalFalconGbpPosts", operation: "DELETE_POST", approved: false, tokenSupplied: false });
    expect("via" in events[0]).toBe(false);
    expect(events[1]).toMatchObject({ approved: true, tokenSupplied: false, via: "repeat" });

    const tokenGate = recordGbpGate(createGbpConfirmationGate(fakeServer(undefined)), () => "session-2");
    const token = bodyOf(await tokenGate.confirm(request({ postId: "post-4" }))).confirmationToken as string;
    await tokenGate.confirm(request({ postId: "post-4", confirmationToken: token }));
    expect(events[3]).toMatchObject({ approved: true, tokenSupplied: true, via: "token" });
    const dialogGate = recordGbpGate(
      createGbpConfirmationGate(fakeServer({ elicitation: { form: {} } }, async () => ({ action: "accept", content: { confirm: true } }))),
      () => "session-3",
    );
    await dialogGate.confirm(request({ postId: "post-5" }));
    expect(events[4]).toMatchObject({ approved: true, via: "dialog" });
  });
});
