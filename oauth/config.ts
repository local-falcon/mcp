/**
 * OAuth 2.0 Configuration for LocalFalcon MCP Server
 *
 * The client ID is public. The client secret comes from OAUTH_CLIENT_SECRET.
 */

export const OAUTH_CONFIG = {
  // Client credentials
  clientId: "74e0d6e848652234efed.localfalconapps.com",
  clientSecret: process.env.OAUTH_CLIENT_SECRET || '',

  // OAuth endpoints — use the app host: "Sign in with Google" redirects to
  // https://app.localfalcon.com/oauth-v2/google, and the PHPSESSID cookie is
  // host-scoped (no Domain attribute), so the www host loses the session
  // across the Google round-trip.
  authorizationUrl: "https://app.localfalcon.com/oauth-v2/authorize",
  tokenUrl: "https://app.localfalcon.com/oauth-v2/token",
  revocationUrl: "https://app.localfalcon.com/oauth-v2/revoke",

  // OAuth settings
  scopes: ["api"],
  responseType: "code",
  grantType: "authorization_code",

  // Callback configuration
  callbackPath: "/oauth/callback",

  // Security settings
  stateExpirationMs: 10 * 60 * 1000, // 10 minutes
  stateLength: 32, // bytes for random state
};
