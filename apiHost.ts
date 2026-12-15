import dotenv from "dotenv";

// Which Local Falcon API this server calls. MCP_ENVIRONMENT=staging switches
// every API call to the staging host; a missing, empty or "production" value
// leaves it on the live API. Only the API host switches: OAuth sign-in
// (app.localfalcon.com) and the plugin server addresses do not.
export const PRODUCTION_API_HOSTNAME = "api.localfalcon.com";
export const STAGING_API_HOSTNAME = "staging.api.localfalcon.com";

export type ApiEnvironment = "production" | "staging";

/** An unrecognised value (a typo, "dev") stays on production and is reported, never guessed at. */
export function resolveApiHostname(value: string | undefined): { hostname: string; environment: ApiEnvironment; unrecognised?: string } {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized === "staging") return { hostname: STAGING_API_HOSTNAME, environment: "staging" };
  if (normalized === "" || normalized === "production") return { hostname: PRODUCTION_API_HOSTNAME, environment: "production" };
  return { hostname: PRODUCTION_API_HOSTNAME, environment: "production", unrecognised: (value ?? "").trim() };
}

// localfalcon.ts builds its base URLs at import time, before server.ts and
// index.ts call dotenv.config(), so .env.local is read here first. dotenv never
// overrides a variable that is already set, so a real environment variable wins.
dotenv.config({ path: ".env.local" });

const resolved = resolveApiHostname(process.env.MCP_ENVIRONMENT);

export const API_HOSTNAME = resolved.hostname;
export const API_ORIGIN = `https://${API_HOSTNAME}`;
export const API_ENVIRONMENT: ApiEnvironment = resolved.environment;

// stderr only: stdout carries the protocol on the STDIO transport.
if (resolved.environment === "staging") {
  console.error(`[api] MCP_ENVIRONMENT=staging: using ${API_ORIGIN}`);
} else if (resolved.unrecognised !== undefined) {
  console.error(`[api] MCP_ENVIRONMENT=${JSON.stringify(resolved.unrecognised.slice(0, 40))} is not "staging" or "production": using ${API_ORIGIN}`);
}
