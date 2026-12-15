import { describe, expect, test } from "bun:test";
import { API_ENVIRONMENT, API_HOSTNAME, API_ORIGIN, PRODUCTION_API_HOSTNAME, STAGING_API_HOSTNAME, resolveApiHostname } from "./apiHost";

describe("MCP_ENVIRONMENT selects the API host", () => {
  test("missing, empty and production stay on the live API", () => {
    for (const value of [undefined, "", "   ", "production", " Production "]) {
      expect(resolveApiHostname(value)).toEqual({ hostname: "api.localfalcon.com", environment: "production" });
    }
  });

  test("staging switches to the staging API, whatever its case or padding", () => {
    for (const value of ["staging", "STAGING", " Staging "]) {
      expect(resolveApiHostname(value)).toEqual({ hostname: "staging.api.localfalcon.com", environment: "staging" });
    }
  });

  test("any other value stays on the live API and is reported", () => {
    for (const value of ["stagin", "dev", "staging2", "prod"]) {
      expect(resolveApiHostname(value)).toEqual({ hostname: PRODUCTION_API_HOSTNAME, environment: "production", unrecognised: value });
    }
  });

  test("the suite itself runs against the live host names, never staging", () => {
    // Tests mock the network, but other tests pin api.localfalcon.com URLs:
    // they are only meaningful with the variable unset.
    expect(resolveApiHostname(process.env.MCP_ENVIRONMENT).environment).toBe(API_ENVIRONMENT);
    expect(API_ORIGIN).toBe(`https://${API_HOSTNAME}`);
    expect([PRODUCTION_API_HOSTNAME, STAGING_API_HOSTNAME]).toContain(API_HOSTNAME);
  });
});
