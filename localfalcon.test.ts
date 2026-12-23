import { describe, expect, test } from "bun:test";
import {
  buildEagerPendingResponse,
  buildScanTimeoutFallback,
  isOnDemandRefusal,
  isTimeoutError,
  parseApiError,
  unreadableReplyError,
  unwrapWithWarnings,
} from "./localfalcon";
import { isPermissionError } from "./ui/geogrid-heatmap/report-loader";

describe("isTimeoutError", () => {
  test("matches fetchWithTimeout's actual error message ('timed out', two words)", () => {
    // The message format thrown by fetchWithTimeout. Previously missed by .includes('timeout').
    expect(isTimeoutError(new Error("Request timed out after 15000ms"))).toBe(true);
  });

  test("matches 'timeout' (one word) variants", () => {
    expect(isTimeoutError(new Error("Connection timeout"))).toBe(true);
    expect(isTimeoutError(new Error("Upstream timeout after 5s"))).toBe(true);
  });

  test("is case insensitive", () => {
    expect(isTimeoutError(new Error("TIMEOUT"))).toBe(true);
    expect(isTimeoutError(new Error("Request TIMED OUT"))).toBe(true);
  });

  test("matches AbortError by name even if message is empty", () => {
    const e = new Error("");
    e.name = "AbortError";
    expect(isTimeoutError(e)).toBe(true);
  });

  test("returns false for non-timeout Errors", () => {
    expect(isTimeoutError(new Error("Invalid input"))).toBe(false);
    expect(isTimeoutError(new Error("HTTP 500 Internal Server Error"))).toBe(false);
    expect(isTimeoutError(new Error(""))).toBe(false);
  });

  test("returns false for non-Error values", () => {
    expect(isTimeoutError("timeout string, not Error")).toBe(false);
    expect(isTimeoutError(null)).toBe(false);
    expect(isTimeoutError(undefined)).toBe(false);
    expect(isTimeoutError({ message: "timeout" })).toBe(false);
  });
});

describe("buildEagerPendingResponse (HTTP 202 branch)", () => {
  const params = {
    placeId: "ChIJxxx",
    keyword: "coffee near me",
    gridSize: "5",
    platform: "google",
  };

  test("surfaces report_key and status from data.data", () => {
    const apiResponse = {
      code: 202,
      success: true,
      message: "Your scan has been created and is currently in progress.",
      data: { report_key: "abc123def456789", status: "pending" },
    };
    const result = buildEagerPendingResponse(apiResponse, params);

    expect(result.success).toBe(true);
    expect(result.report_key).toBe("abc123def456789");
    expect(result.status).toBe("pending");
    expect(result.place_id).toBe(params.placeId);
    expect(result.keyword).toBe(params.keyword);
    expect(result.grid_size).toBe(params.gridSize);
    expect(result.platform).toBe(params.platform);
    expect(result.message).toContain("abc123def456789");
    expect(result.message).toContain("Poll getLocalFalconReport");
    expect(result._mcp_note).toContain("Do NOT retry");
  });

  test("defaults status to 'pending' when the server omits it", () => {
    const apiResponse = { data: { report_key: "xyz" } };
    const result = buildEagerPendingResponse(apiResponse, params);
    expect(result.status).toBe("pending");
    expect(result.report_key).toBe("xyz");
  });

  test("falls back to a listing-based recovery message when report_key is missing", () => {
    // Defensive: the server currently always sets report_key on 202, but the
    // helper handles the missing-key case without throwing.
    const apiResponse = { data: {} };
    const result = buildEagerPendingResponse(apiResponse, params);

    expect(result.success).toBe(true);
    expect(result.report_key).toBeUndefined();
    expect(result.message).toContain("listLocalFalconScanReports");
    expect(result.message).not.toContain("Report key:");
  });
});

describe("buildScanTimeoutFallback (network-timeout branch)", () => {
  const params = {
    placeId: "ChIJyyy",
    keyword: "test keyword",
    gridSize: "3",
    platform: "chatgpt",
  };

  test("returns synthetic success with recovery guidance", () => {
    const result = buildScanTimeoutFallback(params);

    expect(result.success).toBe(true);
    expect(result.message).toContain("network timeout");
    expect(result.message).toContain("listLocalFalconScanReports");
    expect(result.place_id).toBe(params.placeId);
    expect(result.keyword).toBe(params.keyword);
    expect(result.grid_size).toBe(params.gridSize);
    expect(result.platform).toBe(params.platform);
    expect(result._mcp_note).toContain("Do NOT retry");
  });

  test("does not carry a report_key (unrecoverable from this code path)", () => {
    const result = buildScanTimeoutFallback(params);
    expect(result.report_key).toBeUndefined();
  });
});

describe("unwrapWithWarnings", () => {
  test("no warnings: returns inner data unchanged", () => {
    const wrapper = {
      code: 200,
      success: true,
      message: false,
      parameters: [],
      data: { report_key: "abc", keyword: "coffee" },
    };
    const result = unwrapWithWarnings(wrapper);
    expect(result).toEqual({ report_key: "abc", keyword: "coffee" });
    expect(result._warnings).toBeUndefined();
  });

  test("no .data key: falls back to the response itself (matches existing ?? pattern)", () => {
    const shapeless = { some: "thing", no_data_key: true };
    const result = unwrapWithWarnings(shapeless);
    expect(result).toEqual(shapeless);
  });

  test("warnings present: object inner gains _warnings sibling", () => {
    const wrapper = {
      data: { report_key: "abc", arp: "3.80" },
      field_mask_warnings: {
        message: "Some field masks were not found in the data.",
        exceptions: ["reports.fake.name", "foo.bar"],
      },
    };
    const result = unwrapWithWarnings(wrapper);
    expect(result.report_key).toBe("abc");
    expect(result.arp).toBe("3.80");
    expect(result._warnings).toEqual([
      "Unknown field in fieldmask: reports.fake.name",
      "Unknown field in fieldmask: foo.bar",
    ]);
  });

  test("empty exceptions array is treated as no warnings", () => {
    const wrapper = {
      data: { a: 1 },
      field_mask_warnings: { exceptions: [] },
    };
    const result = unwrapWithWarnings(wrapper);
    expect(result).toEqual({ a: 1 });
    expect(result._warnings).toBeUndefined();
  });

  test("warnings + array inner: wraps into { items, _warnings }", () => {
    const wrapper = {
      data: [{ id: 1 }, { id: 2 }],
      field_mask_warnings: { exceptions: ["bad.path"] },
    };
    const result = unwrapWithWarnings(wrapper);
    expect(result.items).toEqual([{ id: 1 }, { id: 2 }]);
    expect(result._warnings).toEqual(["Unknown field in fieldmask: bad.path"]);
  });

  test("warnings + scalar inner: wraps into { value, _warnings }", () => {
    const wrapper = {
      data: "just-a-string",
      field_mask_warnings: { exceptions: ["x"] },
    };
    const result = unwrapWithWarnings(wrapper);
    expect(result.value).toBe("just-a-string");
    expect(result._warnings).toEqual(["Unknown field in fieldmask: x"]);
  });

  test("warnings + null inner: wraps safely", () => {
    const wrapper = {
      data: null,
      field_mask_warnings: { exceptions: ["x"] },
    };
    const result = unwrapWithWarnings(wrapper);
    expect(result.value).toBe(null);
    expect(result._warnings).toEqual(["Unknown field in fieldmask: x"]);
  });

  test("real API response shape: data has 6 good fields + 4 exceptions", () => {
    const wrapper = {
      code: 200,
      code_desc: false,
      success: true,
      message: false,
      parameters: [],
      data: {
        report_key: "ad412d968a25a84",
        date: "4/14/2026 4:00 PM",
        platform: "google",
        arp: "3.80",
        atrp: "11.44",
        solv: "22.22",
      },
      field_masks: [
        "report_key", "date", "platform", "arp", "atrp", "solv",
        "reports.fake.name", "totally_bogus_field", "insights.notreal", "foo.bar.baz",
      ],
      field_mask_warnings: {
        message: "Some field masks were not found in the data.",
        exceptions: [
          "reports.fake.name",
          "totally_bogus_field",
          "insights.notreal",
          "foo.bar.baz",
        ],
      },
    };

    const result = unwrapWithWarnings(wrapper);
    expect(result.report_key).toBe("ad412d968a25a84");
    expect(result.arp).toBe("3.80");
    expect(result.solv).toBe("22.22");
    expect(result._warnings).toEqual([
      "Unknown field in fieldmask: reports.fake.name",
      "Unknown field in fieldmask: totally_bogus_field",
      "Unknown field in fieldmask: insights.notreal",
      "Unknown field in fieldmask: foo.bar.baz",
    ]);
  });
});

// Integration-style verification of unwrapWithWarnings through the actual response-
// handling path used by fetch functions. We don't mock node-fetch here (it's imported
// at the module level, complicating test isolation); instead we simulate the exact
// sequence a fetch function performs: safeParseJson → unwrapWithWarnings → project →
// strip data_points, and assert the final MCP shape. Functionally equivalent to
// end-to-end testing of the wrapper-processing logic, minus the network round-trip.
describe("fetch-function unwrap pattern (end-to-end simulation)", () => {
  test("list projection + warnings: spread preserves _warnings and pagination through the map", () => {
    const apiResponse = {
      code: 200,
      success: true,
      parameters: [],
      data: {
        reports: [{ report_key: "r1" }, { report_key: "r2" }, { report_key: "r3" }],
        count: 3,
        total: 9370,
        next_token: "tok",
      },
      field_mask_warnings: { exceptions: ["garbage.field"] },
    };
    const unwrapped = unwrapWithWarnings(apiResponse);
    // Pages are never trimmed client-side: rows past `limit` would be skipped by next_token.
    const result = {
      ...unwrapped,
      reports: unwrapped.reports.map((report: any) => ({ ...report })),
    };

    expect(result.reports.length).toBe(3);
    expect(result.reports[0].report_key).toBe("r1");
    expect(result.count).toBe(3);
    expect(result.total).toBe(9370);
    expect(result.next_token).toBe("tok");
    expect(result._warnings).toEqual(["Unknown field in fieldmask: garbage.field"]);
  });

  test("single-get + warnings + data_points strip: _warnings survives destructure", () => {
    const apiResponse = {
      code: 200,
      success: true,
      data: {
        report_key: "abc",
        arp: "3.80",
        data_points: [{ huge: true }],
      },
      field_mask_warnings: { exceptions: ["nope"] },
    };
    const unwrapped = unwrapWithWarnings(apiResponse);
    // Strip data_points the way fetchLocalFalconReport does
    const { data_points, ...cleanData } = unwrapped;

    expect(cleanData.report_key).toBe("abc");
    expect(cleanData.arp).toBe("3.80");
    expect(cleanData.data_points).toBeUndefined();
    expect(cleanData._warnings).toEqual(["Unknown field in fieldmask: nope"]);
  });

  test("projection branch (fetchLocalFalconTrendReports-style): conditional _warnings include", () => {
    const apiResponse = {
      data: {
        next_token: "t",
        ai_analysis: "x",
        reports: [{ report_key: "r", last_date: "d", location: "l", keywords: [] }],
      },
      field_mask_warnings: { exceptions: ["fake"] },
    };
    const unwrapped = unwrapWithWarnings(apiResponse);

    // Mirror the projection-branch pattern: build the object, add _warnings only if present
    const out: any = {
      next_token: unwrapped.next_token,
      ai_analysis: unwrapped.ai_analysis,
      reports: unwrapped.reports,
    };
    if (unwrapped._warnings) out._warnings = unwrapped._warnings;

    expect(out.next_token).toBe("t");
    expect(out._warnings).toEqual(["Unknown field in fieldmask: fake"]);
  });
});

describe("parseApiError", () => {
  test("404 with standard wrapper shape: rewrites to 'Report not found' + server suffix", () => {
    const wrapper = JSON.stringify({
      code: 404,
      code_desc: false,
      success: false,
      message: "The report you requested is not available or you do not have permission to view it.",
      parameters: [],
      data: [],
    });
    const err = parseApiError(404, wrapper);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("Report not found");
    expect(err.message).toContain("may not exist, may have expired, or may belong to a different account");
    expect(err.message).toContain("(Server:"); // server message preserved
    expect(err.message).toContain("not available or you do not have permission");
  });

  test("403 with standard wrapper: rewrites to explicit 'Access denied'", () => {
    const wrapper = JSON.stringify({
      code: 403,
      success: false,
      message: "The report you requested is not available or you do not have permission to view it.",
    });
    const err = parseApiError(403, wrapper);
    expect(err.message).toContain("Access denied");
    expect(err.message).toContain("different account");
    expect(err.message).toContain("(Server:");
  });

  test("400 with server message: passes server message through via suffix", () => {
    const wrapper = JSON.stringify({
      code: 400,
      success: false,
      message: "You must specify a report key.",
    });
    const err = parseApiError(400, wrapper);
    expect(err.message).toContain("Invalid request (400)");
    expect(err.message).toContain("You must specify a report key");
  });

  test("401 maps to 'Authentication failed'", () => {
    const wrapper = JSON.stringify({
      code: 401,
      success: false,
      message: "The API key you provided is not valid or no longer active.",
    });
    const err = parseApiError(401, wrapper);
    expect(err.message).toContain("Authentication failed");
    expect(err.message).toContain("API key");
  });

  test("429 maps to 'Rate limit exceeded'", () => {
    const err = parseApiError(429, JSON.stringify({ code: 429, message: "Too many requests" }));
    expect(err.message).toContain("Rate limit exceeded");
  });

  test("plain-text error body (non-JSON, e.g., reviewsAnalysis endpoint): falls back to status + body", () => {
    // Some endpoints (e.g., reviewsAnalysis) return plain text rather than the standard wrapper
    const err = parseApiError(500, "You do not have permission to access this resource.");
    expect(err.message).toContain("status 500");
    expect(err.message).toContain("You do not have permission");
  });

  test("accepts an already-parsed data object (action-endpoint call pattern)", () => {
    const parsed = { code: 404, message: "The report you requested is not available..." };
    const err = parseApiError(404, parsed);
    expect(err.message).toContain("Report not found");
    expect(err.message).toContain("(Server:");
  });

  test("empty server message: falls back gracefully", () => {
    const err = parseApiError(404, JSON.stringify({ code: 404, message: "" }));
    expect(err.message).toContain("Report not found");
    expect(err.message).not.toContain("(Server:"); // no suffix when message is empty
  });

  test("unknown 5xx: generic fallback with status", () => {
    const err = parseApiError(503, JSON.stringify({ code: 503, message: "Service unavailable" }));
    expect(err.message).toContain("Local Falcon API error: 503");
    expect(err.message).toContain("Service unavailable");
  });

  test("totally empty error body: doesn't crash, generic fallback", () => {
    const err = parseApiError(500, "");
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("500");
  });

  test("server code differs from status (takes server code)", () => {
    // If the server returns HTTP 200 but code:404 in body (unusual but possible)
    const wrapper = JSON.stringify({ code: 404, message: "nope" });
    const err = parseApiError(200, wrapper);
    expect(err.message).toContain("Report not found");
    expect(err.httpStatus).toBe(200);
  });
});

describe("isOnDemandRefusal", () => {
  const ON_DEMAND = "You do not have permission to access Local Falcon On-Demand API endpoints.";

  test("parseApiError keeps the effective status and server message on the Error", () => {
    const err = parseApiError(401, JSON.stringify({ code: 401, success: false, message: ON_DEMAND }));
    expect(err.status).toBe(401);
    expect(err.serverMessage).toBe(ON_DEMAND);
    expect(err.message).toBe(`Authentication failed. Check your API key. (Server: ${ON_DEMAND})`);
  });

  test("true for the API's On-Demand 401, as a body string or a parsed object", () => {
    expect(isOnDemandRefusal(parseApiError(401, JSON.stringify({ code: 401, message: ON_DEMAND })))).toBe(true);
    expect(isOnDemandRefusal(parseApiError(401, { code: 401, message: ON_DEMAND }))).toBe(true);
  });

  test("false for a 401 with another message, or no message", () => {
    expect(isOnDemandRefusal(parseApiError(401, JSON.stringify({ code: 401, message: "The API key you provided is not valid or no longer active." })))).toBe(false);
    expect(isOnDemandRefusal(parseApiError(401, ""))).toBe(false);
  });

  test("false for an On-Demand message under any other status", () => {
    for (const status of [400, 403, 404, 429, 500]) {
      expect(isOnDemandRefusal(parseApiError(status, JSON.stringify({ code: status, message: ON_DEMAND })))).toBe(false);
    }
  });

  test("false for errors that did not come from parseApiError, even if the text mentions On-Demand", () => {
    expect(isOnDemandRefusal(new Error(`Authentication failed. Check your API key. (Server: ${ON_DEMAND})`))).toBe(false);
    expect(isOnDemandRefusal(new Error("Request timed out after 30000ms"))).toBe(false);
    expect(isOnDemandRefusal({ status: 401, serverMessage: ON_DEMAND })).toBe(false);
    expect(isOnDemandRefusal(undefined)).toBe(false);
  });
});

// The API's machine-readable reason rides on the Error beside the status. Only
// GBP_NOT_LINKED swaps the composed message for the server's own; every other
// message keeps its wording, because isRetryableError and the heatmap's
// isPermissionError match on that text.
describe("parseApiError detail", () => {
  test("keeps code_desc and gbp_link_status", () => {
    const e = parseApiError(400, { code: 400, code_desc: "GBP_NOT_LINKED", gbp_link_status: "reauth", message: "Access has expired." });
    expect(e.codeDesc).toBe("GBP_NOT_LINKED");
    expect(e.gbpLinkStatus).toBe("reauth");
    expect(e.message).toBe("Access has expired.");
    expect(e.status).toBe(400);
    expect(e.serverMessage).toBe("Access has expired.");
  });

  test("reads them from a body string as well as a parsed object", () => {
    const e = parseApiError(400, JSON.stringify({ code: 400, code_desc: "GBP_NOT_LINKED", gbp_link_status: "not_managed", message: "Not managed." }));
    expect(e.codeDesc).toBe("GBP_NOT_LINKED");
    expect(e.gbpLinkStatus).toBe("not_managed");
    expect(e.message).toBe("Not managed.");
  });

  test("falls back to the error field", () => {
    const e = parseApiError(403, { code: 403, error: "MISSING_NAME", message: "x" });
    expect(e.codeDesc).toBe("MISSING_NAME");
    expect(e.message).toContain("Access denied.");
  });

  test("code_desc wins over the error field", () => {
    expect(parseApiError(400, { code: 400, code_desc: "A", error: "B", message: "x" }).codeDesc).toBe("A");
  });

  test("the API's default code_desc:false, and non-string values, are no code", () => {
    for (const body of [{ code: 400, code_desc: false, message: "x" }, { code: 400, code_desc: "", error: 7, message: "x" }, { code: 400, gbp_link_status: false, message: "x" }, "plain text"]) {
      const e = parseApiError(400, body);
      expect(e.codeDesc).toBeUndefined();
      expect(e.gbpLinkStatus).toBeUndefined();
    }
  });

  test("a 400 without code_desc keeps today's wording", () => {
    expect(parseApiError(400, { code: 400, message: "Bad metric." }).message).toBe("Invalid request (400). (Server: Bad metric.)");
  });

  test("a 400 with any other code_desc keeps today's wording", () => {
    const e = parseApiError(400, { code: 400, code_desc: "INVALID_ARGUMENT", message: "Bad metric." });
    expect(e.codeDesc).toBe("INVALID_ARGUMENT");
    expect(e.message).toBe("Invalid request (400). (Server: Bad metric.)");
  });

  test("GBP_NOT_LINKED with no server message keeps today's wording", () => {
    const e = parseApiError(400, { code: 400, code_desc: "GBP_NOT_LINKED", message: "" });
    expect(e.codeDesc).toBe("GBP_NOT_LINKED");
    expect(e.message).toBe("Invalid request (400). No server detail provided.");
  });

  test("a coded 5xx still reads as an API error, so it is retried as before", () => {
    const e = parseApiError(503, JSON.stringify({ code: 503, code_desc: "SOMETHING", message: "x" }));
    expect(e.codeDesc).toBe("SOMETHING");
    expect(e.message).toBe("Local Falcon API error: 503 (Server: x)");
    expect(e.message).toContain("API error: 5");
  });

  test("a 403 with a vague server message still reads as a permission error to the heatmap", () => {
    for (const body of [{ code: 403, message: "Not available." }, { code: 403, code_desc: "SOMETHING", message: "Not available." }]) {
      const e = parseApiError(403, body);
      expect(e.message).toBe("Access denied. This resource belongs to a different account, or the API key / OAuth token lacks permission. Verify the API key and scope. (Server: Not available.)");
      expect(isPermissionError(e)).toBe(true);
      expect(isPermissionError(e.message)).toBe(true);
    }
  });
});

describe("unreadableReplyError", () => {
  test("500 and above: a temporary problem, with the status", () => {
    for (const status of [500, 502, 503, 504]) {
      const e = unreadableReplyError(status);
      expect(e.message).toBe(`Local Falcon had a temporary problem (HTTP ${status}). Try again shortly.`);
      expect(e.status).toBe(status);
    }
  });

  test("400 to 499: could not be read, with the status", () => {
    for (const status of [400, 404, 429, 499]) {
      const e = unreadableReplyError(status);
      expect(e.message).toBe(`Local Falcon returned a reply that could not be read (HTTP ${status}).`);
      expect(e.status).toBe(status);
    }
  });

  test("below 400: could not be read, and no HTTP error is claimed", () => {
    for (const status of [200, 202, 302]) {
      const e = unreadableReplyError(status);
      expect(e.message).toBe("Local Falcon returned a reply that could not be read. Try again shortly.");
      expect(e.message).not.toContain("HTTP");
      expect(e.status).toBe(status);
    }
  });

  test("none of the copy matches the retry rule, so retry behaviour is unchanged", () => {
    for (const status of [200, 404, 502]) {
      expect(unreadableReplyError(status).message).not.toMatch(/network|timeout|API error: 5/);
    }
  });
});

// Three refusals whose generic wording misled: a credit shortfall read as a
// permission problem, a daily limit as "wait a moment", Google's quota as a bad
// request. Checked in a fixed order so one cannot swallow another.
describe("parseApiError: credits, limits and Google's quota say what they are", () => {
  const QUOTA = "Google is limiting requests for Business Profile data right now. Wait about a minute before trying again; repeating the call immediately will fail the same way.";
  const DAILY = "This account has used its limit of 5 Google Business Profile reads per 24 hours. The limit resets as calls from the last 24 hours age out. Accounts with a Local Falcon plan have no limit: https://www.localfalcon.com/pricing";
  const HOURLY = "You have submitted the maximum of 20 feedback entries per hour. Please wait and try again.";
  const NO_CREDITS = "You do not have enough credits to perform this search. This search requires 2 credits.";

  test("403 about credits: 'Not enough credits.', the server message, then what to do", () => {
    for (const message of [NO_CREDITS, "Insufficient credits for this campaign."]) {
      const e = parseApiError(403, { code: 403, success: false, message });
      expect(e.message).toBe(`Not enough credits. ${message} Don't retry: it will be refused the same way until the balance changes. viewLocalFalconAccountInformation shows the current balance.`);
      expect(e.status).toBe(403);
      expect(e.serverMessage).toBe(message);
    }
  });

  test("403 for a business that is not saved: says to save it first", () => {
    for (const message of ["This location hasn't been added to your saved locations", "This location has not been added to your saved locations."]) {
      const e = parseApiError(403, { code: 403, success: false, message });
      expect(e.message).toBe(`This business isn't saved in this Local Falcon account, so it can't be scanned yet. Save it first with saveLocalFalconBusinessLocationToAccount. If you don't have its Place ID, find it with searchForLocalFalconBusinessLocation (searches usually use 2 credits; new accounts get a few free). Then run the scan again. (Server: ${message})`);
      expect(e.status).toBe(403);
      expect(e.serverMessage).toBe(message);
    }
    // Only a 403 says this about a scan.
    expect(parseApiError(400, { code: 400, message: "This location hasn't been added to your saved locations" }).message).toStartWith("Invalid request (400).");
  });

  test("429 naming a per-day or per-hour limit: 'Limit reached.' then the server message", () => {
    for (const message of [DAILY, HOURLY]) {
      const e = parseApiError(429, JSON.stringify({ code: 429, success: false, message }));
      expect(e.message).toBe(`Limit reached. ${message}`);
      expect(e.status).toBe(429);
    }
  });

  test("GBP_QUOTA_EXCEEDED under any status: Google's quota, and how long to wait", () => {
    for (const status of [400, 429, 403, 500]) {
      const e = parseApiError(status, { code: status, code_desc: "GBP_QUOTA_EXCEEDED", success: false, message: "Quota exceeded for quota metric 'Requests' per hour. Not enough credits." });
      expect(e.message).toBe(QUOTA);
      expect(e.codeDesc).toBe("GBP_QUOTA_EXCEEDED");
      expect(e.status).toBe(status);
    }
    // With no server message at all.
    expect(parseApiError(400, { code: 400, code_desc: "GBP_QUOTA_EXCEEDED" }).message).toBe(QUOTA);
  });

  test("precedence: a not-linked refusal is not relabelled by words in its message", () => {
    const message = "Not linked. You have insufficient access; the import runs once per hour.";
    for (const status of [400, 403, 429]) {
      expect(parseApiError(status, { code: status, code_desc: "GBP_NOT_LINKED", gbp_link_status: "not_managed", message }).message).toBe(message);
    }
  });

  test("a 403 that says 'insufficient' about something other than credits is not relabelled", () => {
    for (const message of ["Insufficient permissions to view this report.", "Request had insufficient authentication scopes."]) {
      const e = parseApiError(403, { code: 403, success: false, message });
      expect(e.message).toBe(`Access denied. This resource belongs to a different account, or the API key / OAuth token lacks permission. Verify the API key and scope. (Server: ${message})`);
      expect(isPermissionError(e)).toBe(true);
    }
  });

  test("a plain 403 still returns today's 'Access denied…' text", () => {
    const e = parseApiError(403, { code: 403, success: false, message: "You do not have permission to access this resource." });
    expect(e.message).toBe("Access denied. This resource belongs to a different account, or the API key / OAuth token lacks permission. Verify the API key and scope. (Server: You do not have permission to access this resource.)");
    expect(parseApiError(403, { code: 403 }).message).toBe("Access denied. This resource belongs to a different account, or the API key / OAuth token lacks permission. Verify the API key and scope.");
  });

  test("a plain 429 still returns today's 'Rate limit exceeded…' text", () => {
    expect(parseApiError(429, { code: 429, message: "Too many requests" }).message).toBe("Rate limit exceeded. Wait a moment before retrying. (Server: Too many requests)");
    expect(parseApiError(429, { code: 429 }).message).toBe("Rate limit exceeded. Wait a moment before retrying.");
  });

  test("the credit and limit wording applies to their own status only", () => {
    expect(parseApiError(400, { code: 400, message: NO_CREDITS }).message).toBe(`Invalid request (400). (Server: ${NO_CREDITS})`);
    expect(parseApiError(403, { code: 403, message: HOURLY }).message).toContain("Access denied.");
    expect(parseApiError(429, { code: 429, message: NO_CREDITS }).message).toContain("Rate limit exceeded.");
    expect(parseApiError(503, { code: 503, message: HOURLY }).message).toBe(`Local Falcon API error: 503 (Server: ${HOURLY})`);
  });
});
