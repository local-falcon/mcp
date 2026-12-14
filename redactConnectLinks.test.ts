import { describe, expect, test } from "bun:test";
import { redactConnectLinks, redactConnectLinksInBody } from "./telemetry/fingerprint.js";

const LINK = "https://app.localfalcon.com/oauth-v2/connect?t=abc123DEF456ghi.1765400000." + "0f".repeat(32);
const SAFE = "https://app.localfalcon.com/oauth-v2/connect?t=[redacted]";

describe("a connect link is never recorded", () => {
  test("the signed part is replaced and the rest of the text is kept", () => {
    expect(redactConnectLinks(`give them this link: ${LINK} (valid 30 minutes). Scans still work.`)).toBe(
      `give them this link: ${SAFE} (valid 30 minutes). Scans still work.`,
    );
  });

  test("every link in a text is replaced, including inside JSON", () => {
    const body = JSON.stringify({ message: `open ${LINK}`, gbp_connect_url: LINK, data: { connect_url: LINK } });
    const out = redactConnectLinks(body);
    expect(out).not.toContain("abc123DEF456ghi");
    expect(out).not.toContain("0f0f0f");
    expect(JSON.parse(out).data.connect_url).toBe(SAFE);
    expect(out.split("[redacted]").length - 1).toBe(3);
  });

  test("text with no link is returned unchanged", () => {
    const text = '{"success":true,"data":{"credits":170}}';
    expect(redactConnectLinks(text)).toBe(text);
    expect(redactConnectLinks("")).toBe("");
  });

  test("a body held as a Buffer is redacted too, and one without a link is the same Buffer", () => {
    const withLink = Buffer.from(`{"connect_url":"${LINK}"}`, "utf8");
    const out = redactConnectLinksInBody(withLink);
    expect(Buffer.isBuffer(out)).toBe(true);
    expect(out.toString()).toBe(`{"connect_url":"${SAFE}"}`);
    const plain = Buffer.from("no link here", "utf8");
    expect(redactConnectLinksInBody(plain)).toBe(plain);
    expect(redactConnectLinksInBody(`x ${LINK}`)).toBe(`x ${SAFE}`);
  });
});
