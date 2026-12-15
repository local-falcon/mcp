# CLAUDE.md — @local-falcon/mcp

## Project Overview

This is the **Local Falcon MCP Server** (`@local-falcon/mcp`), a Model Context Protocol server that wraps the [Local Falcon API](https://docs.localfalcon.com). It enables AI agents to run geo-grid rank tracking scans, retrieve reports, manage campaigns, monitor Google Business Profiles, and analyze competitive positioning across AI search platforms, Google Maps, and Apple Maps.

**Package:** [`@local-falcon/mcp`](https://www.npmjs.com/package/@local-falcon/mcp) (npm)
**Version:** 1.4.24
**License:** MIT
**Runtime:** Node.js 20+
**Language:** TypeScript (strict mode)

## Architecture

```
index.ts          → Entry point. Transport selection (STDIO, SSE, HTTP), session management, OAuth 2.1
server.ts         → MCP tool registrations. Exports getServer() with session-selected tool registration
serverInfo.ts     → What initialize returns besides the tools: title, one-line description, website, icon, instructions
localfalcon.ts    → API client layer. All fetch functions, rate limiting, retry logic, timeout handling
gbpConfirmation.ts → Human approval gate for the eight destructive GBP writes (elicitation, else preview → single-use token, or an identical repeat call where the client cannot send one)
gbpResults.ts     → Response data for two GBP tools: which review replies posted, and when more review pages exist
googleConnect.ts  → Response data: the link that connects another Google account, on account information and one Knowledge Base article
starterPrompts.ts → Normal profile: five starter prompts
oauth/            → OAuth 2.1 authorization server (routes, provider, config, state/client stores)
plugins/local-falcon/ → The Claude plugin: manifest, server address and the only copy of the skills
chatgpt/          → The ChatGPT package's manifest and server file; scripts/build-chatgpt-plugin.mjs builds the package
```

### Key Design Patterns

- **`server.ts`** exports a single `getServer(sessionMapping)` function that creates and returns an `McpServer` instance with profile-selected tools registered via `server.tool(name, description, zodSchema, annotations, handler)`. Every tool includes MCP tool annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`) that signal to AI clients whether a tool reads data or modifies state.
- **`localfalcon.ts`** contains one exported function per API endpoint. Two call patterns:
  - **URL params (v1):** `new URL(endpoint)` → `url.searchParams.set()` → POST with JSON headers
  - **FormData (v2):** `new FormData()` → `form.append()` → POST with form body
- **API key resolution:** `getApiKey(ctx)` checks the session mapping first (for OAuth-authenticated remote sessions), then falls back to `process.env.LOCAL_FALCON_API_KEY` (for STDIO/local use).
- **`handleNullOrUndefined()`** converts null/undefined Zod outputs to empty strings before passing to API client functions. The API client functions then use `if (value)` guards to skip empty params.

### Infrastructure (localfalcon.ts)

| Component | Details |
|---|---|
| Rate Limiter | Sliding window, 5 requests per 1000ms |
| Retry | `withRetry`: up to 3 retries, waiting 1 s, 2 s, then 4 s. `isRetryableError` retries an error whose message contains `network`, `timeout` or `API error: 5`. See "What is retried" below |
| Timeout | 30s default (`DEFAULT_TIMEOUT_MS`), 60s for long operations (`LONG_OPERATION_TIMEOUT_MS`) |
| JSON Parsing | `safeParseJson()` helper with error logging |
| Attribution | `request_source` stamped on every API call — see below |

### What is retried

- **Network errors** (message contains `network`): retried by every function that uses `withRetry`.
- **Timeouts are not retried.** `fetchWithTimeout` reports one as `Request timed out after Nms`,
  which contains none of the three markers. A timed-out request may have reached the API.
- **5xx replies** are retried only where the reply is parsed inside the `withRetry` callback, so
  that the `Local Falcon API error: 5xx` error is thrown inside it: the report, list, Knowledge
  Base and On-Demand reads. Campaign create/update/pause/resume/reactivate, Falcon Guard actions,
  saving a location, account info, reviews analysis and every Business Profile call (`gbpRequest`)
  parse the reply outside the callback, so a 5xx there is reported, not retried. Their network
  errors are still retried.
- **Business Profile calls that add something are sent once:** `create-post`, `create-media`,
  `create-link` and `add-services` (`GBP_SEND_ONCE` in `localfalcon.ts`). A retry after a dropped
  connection could publish the same post, photo, link or service twice. A transport failure there
  is reported as "result is unknown, check the profile before trying again". Updates, deletes,
  review replies and reads keep the shared retry.
- **Never retried:** `runLocalFalconScan`, `runLocalFalconCampaign`, `submitLocalFalconFeedback`
  and `searchForLocalFalconBusinessLocation`. Each calls `fetchWithTimeout` once, because a
  request that failed after it left may already have been acted on: a scan or campaign run spends
  credits, a submission emails the team, and each submitted search costs 2 credits. The failure
  is reported instead. The On-Demand fallback in `getLocalFalconGoogleBusinessLocations` uses
  the same search function.
- **`fetchLocalFalconGbpConnectLink` is sent once too**, for a different reason: its reply is
  extra data on an answer that is complete without it, so a retry would only hold that answer
  up. It has a 5 second timeout, and its failure is never reported (see "Connecting a Google
  Account").

### Request Source Attribution

Every outgoing Local Falcon API call carries a `request_source` parameter naming the client
that caused it, so usage can be attributed per integration instead of arriving as one
undifferentiated stream from this server.

**Applied at one choke point.** `applyRequestSource()` runs inside `fetchWithTimeout()`, which
all 43 call sites funnel through, so a new endpoint cannot forget it. The value goes on the
query string for every call and additionally into the body of the form-posting v2/`gbp`
endpoints, so it is readable from either. `set()` rather than `append()` keeps it idempotent —
`withRetry` re-invokes its callback with the same `FormData` instance. Scoped to hostname
`api.localfalcon.com`, so `fetchImageAsBase64` image URLs and the `app.localfalcon.com` OAuth
endpoints are untouched.

**Carried in `AsyncLocalStorage`** (`requestSource.ts`), entered by one middleware in
`createBaseApp`. The alternative was threading a parameter through ~100 client functions and
all 63 tool handlers, each of which would additionally need the tool `extra`/`ctx` plumbed in.
The context survives `await`, the rate limiter's queueing and the retry backoff timers.

**Resolution is tiered, best signal wins.** Recognised clients collapse to a canonical label
whichever signal reveals them; unrecognised callers report their literal Origin/Referer host
(port dropped). Values are charset-restricted and length-capped — headers are attacker input.

| Tier | Signal | Example value |
|---|---|---|
| 4 platform | Known host, `clientInfo.name` or User-Agent token | `chatgpt`, `claude` |
| 3 domain | Origin, else Referer hostname | `app.partner.example` |
| 2 clientName | MCP `clientInfo.name` from the initialize body | `some-agent` |
| 1 userAgent | User-Agent product token | `curl` |
| 0 fallback | `LOCAL_FALCON_REQUEST_SOURCE`, or `stdio` in STDIO mode | `stdio` |

**Why tiers, and why ChatGPT needs them.** ChatGPT reaches this server two ways with different
signals: the connector calls server-side with **no Origin header at all**, identifying itself
only by `User-Agent: openai-mcp/1.0.0`, while the MCP App widget calls from an unpredictable
`*.web-sandbox.oaiusercontent.com` sandbox — which, being a sandboxed iframe, may send the
literal `Origin: null`. A host-only implementation would therefore miss ChatGPT's plugin on the
path that matters and spread its widget traffic across a subdomain per session. Both paths
resolve to `chatgpt`.

Tiers also matter because the best signal rarely arrives on the request that opens a session:
the connector's `initialize` carries `clientInfo` but no Origin, and the `GET /sse` that creates
an SSE session precedes the `initialize` naming the client. `SessionData.requestSource` therefore
remembers the best tier seen and is upgraded, never downgraded, so later calls with no
identifying headers still report the right client. The resolved value is logged on session
creation.

### Transport Modes

Started via CLI argument to `index.ts`:

| Mode | Command | Description |
|---|---|---|
| `stdio` (default) | `npm run start` or `npm run start:stdio` | Standard I/O for local MCP clients |
| `sse` | `npm run start:sse` | Server-Sent Events, OAuth 2.1 protected |
| `http` | `npm run start:http` | Streamable HTTP, OAuth 2.1 protected |
| `HTTPAndSSE` | `npm run start:HTTPAndSSE` | Both HTTP and SSE on same server |

Remote modes (SSE, HTTP) use OAuth 2.1 with PKCE for authentication. The server implements RFC 8414 (Authorization Server Metadata), RFC 9728 (Protected Resource Metadata), and RFC 7591 (Dynamic Client Registration).

### OAuth Client Model

**One static `client_id` by design.** Every integration receives the same
`client_id` (`OAUTH_CONFIG.clientId`). Users must hold a Local Falcon account and log in
regardless, so per-client registration would add nothing. Clients are OAuth 2.1 *public*
clients authenticating with PKCE only — no `client_secret` is ever issued, and `client_id`
confidentiality is not a security boundary.

**Registration grants no trust.** `POST /register` (RFC 7591) is unauthenticated open
registration. It mints no per-client identity and stores nothing. The authoritative control is
the redirect URI policy in `oauth/clientStore.ts` (`checkRedirectUri`), which is stateless —
loopback per RFC 8252, or an https URI on an allowlisted MCP client platform host.

Operators extend it two ways, both server-side only and never reachable over HTTP:

| Env var | Matching | When to use |
|---|---|---|
| `ADDITIONAL_TRUSTED_REDIRECT_URIS` | **Exact URI.** Host/scheme case-fold, default port implied; path and query significant. | Preferred — grants one endpoint, not sibling paths or subdomains. Reason: `operator-allowlisted-uri`. |
| `ADDITIONAL_TRUSTED_REDIRECT_DOMAINS` | Bare domain **plus every subdomain**. | Only when the exact callback is unknown ahead of time. Reason: `trusted-domain`. |

Neither can widen the structural rules: scheme, fragment and userinfo are checked *before* any
allowlist, so a `javascript:` or fragment-bearing entry can never take effect. Malformed entries
are dropped with a startup warning.

It is enforced at three points, all of which must stay in agreement:

| Point | Behaviour |
|---|---|
| `POST /register` | `400 invalid_redirect_uri` if a URI is structurally impossible, or if **none** of the supplied URIs is usable. A mix containing a usable URI is accepted and reflected unchanged. |
| `GET /oauth/authorize` | `redirect_uri` is required; a disallowed one is `400`. |
| `GET /oauth/callback` | Re-validated before the authorization code is delivered, so a poisoned or stale state entry cannot exfiltrate. |

**Why `/register` rejects rather than filtering.** The MCP SDK's client metadata schema requires
`redirect_uris` (`shared/auth.js` — `z.array(SafeUrlSchema)`, not optional), so the response
cannot omit an offending entry, and silently dropping one could desync a client. Reflecting a URI
that `/oauth/authorize` would later refuse is what made this endpoint look exploitable in an
external security report, hence reject-or-reflect.

**Why "none usable" rather than per-URI.** A client supplying a mix keeps working. The TS SDK
authorizes with the same single `provider.redirectUrl` it registers and never compares the
reflected list, but other clients are not the TS SDK, so this avoids breaking a
register-one/authorize-with-another client.

**Accepted limitation.** Because the upstream consent screen is rendered by
`app.localfalcon.com` against our single fixed `client_id`, it always reads "LocalFalcon MCP"
regardless of which client initiated the flow — a user cannot visually distinguish a legitimate
integration from an attacker's. That is precisely why the redirect allowlist is the hard control
and must be enforced identically at all three points above. Note also that each bare vendor
domain in the allowlist delegates trust to its whole subdomain tree, so an open redirect or
subdomain takeover there would be a code-exfil path.

**Tokens.** The access token *is* the Local Falcon API key, verified against the API
(`oauth/provider.ts`, 1 h cache); `expires_in: 86400` is advisory. Clients that honour it (Grok)
refresh daily, so the refresh grant must not fail spuriously. Refresh tokens
(`oauth/refreshToken.ts`) are therefore **stateless**: AES-256-GCM over
`{apiKey, iat, jti}` under `OAUTH_REFRESH_TOKEN_SECRET`, 30-day TTL, one per client. They were
previously an in-memory map with one token per API key, so every deploy and every other
client's login on the same account forced a re-login. The secret must be stable and shared by
all instances; unset means a per-process random key (old behaviour) and a startup warning.

| Refresh outcome | Response |
|---|---|
| Forged, wrong secret, expired, or issued before the key's revocation | `400 invalid_grant` |
| API key rejected by the liveness check | `400 invalid_grant` |
| Liveness check fails transiently (timeout, 5xx, 429) | `503 temporarily_unavailable` + `Retry-After` — never `invalid_grant` |
| Token already redeemed, within 2 min | Accepted (client lost the previous response) |
| Token already redeemed, after 2 min | `400 invalid_grant` (replay of a rotated-out token) |

Redemption and revocation records are in-memory and best-effort; the liveness check is the
durable guard, since `/oauth/revoke` also revokes the key upstream.

**Not applicable to STDIO.** `/register` and the `/oauth/*` routes live in `createBaseApp`,
reached only for `sse`/`http`/`HTTPAndSSE`. The `stdio` path builds only a
`StdioServerTransport`, so local npm/MCPB installs never execute any of this.

## Server Instructions and Details

What a client receives from `initialize`, before it lists a tool. All of it is in `serverInfo.ts`,
and both profiles receive the same values.

| Field | Value |
|---|---|
| `serverInfo.name` | `Local Falcon MCP Server`. Unchanged: analytics and clients may key on it |
| `serverInfo.title` | `Local Falcon` |
| `serverInfo.description` | One line: `AI visibility, local search intelligence, and Google Business Profile management platform` |
| `serverInfo.websiteUrl` | `https://www.localfalcon.com` |
| `serverInfo.icons` | One 64 x 64 PNG, inline as a `data:` URI. The same bytes as `assets/icons/server-icon-64.png` |
| `instructions` | About 2,400 characters: what Local Falcon is for, what it can do, and the rules that prevent mistakes |

**`description` is one line; guidance goes in `instructions`.** Until 1.4.24 the server sent a
17,000-character guide as the `description` and nothing as `instructions`. AI apps read
`instructions`, and Claude drops the server details, icon and title included, when they are over
its size limit. `serverInfo.test.ts` holds `JSON.stringify(serverInfo)` under 16,000 characters on
both profiles and the icon at 6,144 bytes or less. The icon is a PNG because Claude discards an
inline SVG icon.

**The instructions are approved text, pinned by hash.** Every conversation that has the server
connected carries them, so they stay short: reference material belongs in the tool descriptions
and the skills. One text serves every client, the ChatGPT profile included, so the test also
checks that it carries no purchase, pricing, plan or recharge wording, names no AI platform, and
names only tools the ChatGPT profile has. A change to the text needs approval first, then the new
hash in the test. The text is an array of lines in the source, so it is the same whatever line
endings the checkout uses.

**The same icon elsewhere.** `GET /favicon.ico` serves the PNG decoded from the constant
(`image/png`, cached for a day), so no file path is resolved at run time. `logo_uri` in the
`POST /register` response is `REGISTRATION_LOGO_URI`, a file on the public Local Falcon site.

**Domain verification files.** `index.ts` serves two files that platforms fetch to prove we
control this host: `/.well-known/openai-apps-challenge` (OpenAI) and
`/.well-known/muse-challenge/<MUSE_CHALLENGE_TOKEN>` (Muse, `muse-challenge=<token>`). Both are
plain text, need no sign-in and never redirect. The tokens are public by design, so they are
hard-coded; `domainChallenges.test.ts` pins both. A new Muse challenge means a new token here.

## Tool Inventory

Tool names, titles, descriptions and input schemas are what AI apps read, and the live ChatGPT
plugin was reviewed with them, so none changes without approval. `toolWording.test.ts` pins the
wording approved for 1.4.24 and the full list of tool names on both profiles. Titles are in
`annotations.title`; only `getLocalFalconReport` has a top-level `title`.

### Account Retrieval and Business Lookup

| Tool | Description |
|---|---|
| `listLocalFalconScanReports` | List scan reports. Filter by placeId, keyword, platform, gridSize, date range, campaignKey |
| `getLocalFalconReport` | Get a specific scan report by report_key, or up to 50 comma-separated report keys in one call (key figures per report unless a fieldmask is given; no `data_points`, no heatmap) |
| `listLocalFalconTrendReports` | List trend reports. Filter by placeId, keyword, platform, date range |
| `getLocalFalconTrendReport` | Get a specific trend report by report_key, or up to 50 comma-separated report keys in one call |
| `listLocalFalconLocationReports` | List location reports. Filter by placeId, keyword, date range |
| `getLocalFalconLocationReport` | Get a specific location report by report_key, or up to 50 comma-separated report keys in one call |
| `listLocalFalconKeywordReports` | List keyword reports. Filter by keyword, date range |
| `getLocalFalconKeywordReport` | Get a specific keyword report by report_key, or up to 50 comma-separated report keys in one call |
| `getLocalFalconCompetitorReports` | List competitor reports. Filter by placeId, keyword, gridSize, date range |
| `getLocalFalconCompetitorReport` | Get a specific competitor report by report_key, or up to 50 comma-separated report keys in one call |
| `listLocalFalconCampaignReports` | List campaign reports. Filter by placeId, date range, runDate |
| `getLocalFalconCampaignReport` | Get a specific campaign report by report_key, optional run date (YYYY-MM-DD from `runs`; MM/DD/YYYY is converted) |
| `listLocalFalconGuardReports` | List Falcon Guard reports. Filter by status, date range |
| `getLocalFalconGuardReport` | Get a specific guard report by placeId, optional date range |
| `listLocalFalconReviewsAnalysisReports` | List reviews analysis reports. Filter by placeId, frequency, reviewsKey |
| `getLocalFalconReviewsAnalysisReport` | Get a specific reviews analysis report by report_key |
| `listAllLocalFalconLocations` | List saved locations in the account, with their Place IDs. The first place to look for a business: instant, no credits. Filter by query, gbpLinked; paginate with limit/nextToken |
| `listLocalFalconLocationGroups` | List saved account location groups |
| `getLocalFalconGoogleBusinessLocations` | Normal profile only: public Google search for a business that is not saved yet, with separate metered billing. It does not list the account's own locations. Title: `Find a Business on Google (Not Saved Yet)` |
| `listLocalFalconAutoScans` | List individually scheduled auto-scans. Filter by placeId, keyword, gridSize, frequency, status, platform |
| `viewLocalFalconAccountInformation` | Get account info (user, credits, subscription). Optional returnField filter |

### Actions and Utilities

| Tool | Description |
|---|---|
| `runLocalFalconScan` | Run a new geo-grid scan (costs credits) |
| `createLocalFalconCampaign` | Create a scheduled campaign; optional platforms, keyword type and per-location settings; keywords support placeholders |
| `updateLocalFalconCampaign` | Edit a campaign — settings, locations, or keywords (action-driven) |
| `runLocalFalconCampaign` | Manually trigger a campaign run (costs credits) |
| `pauseLocalFalconCampaign` | Pause a campaign schedule |
| `resumeLocalFalconCampaign` | Resume a paused/deactivated campaign |
| `reactivateLocalFalconCampaign` | Reactivate a campaign deactivated for insufficient credits |
| `addLocationsToFalconGuard` | Add location(s) to Falcon Guard monitoring |
| `pauseFalconGuardProtection` | Pause Guard monitoring for location(s) |
| `resumeFalconGuardProtection` | Resume Guard monitoring for location(s) |
| `removeFalconGuardProtection` | Remove location(s) from Guard entirely |
| `searchForLocalFalconBusinessLocation` | Search Google or Apple Maps for a business that is not saved yet (saved ones are left out of the results); costs 2 existing credits per successful search. Title: `Search Google or Apple Maps for a Business` |
| `saveLocalFalconBusinessLocationToAccount` | Save a business to the Local Falcon account |
| `getLocalFalconGrid` | Generate grid coordinates for manual single-point checks |
| `getLocalFalconRankingAtCoordinate` | Normal profile only: single-coordinate ranking with separate metered billing |
| `getLocalFalconKeywordAtCoordinate` | Normal profile only: single-coordinate search with separate metered billing |
| `searchLocalFalconKnowledgeBase` | Search the help/docs knowledge base |
| `getLocalFalconKnowledgeBaseArticle` | Get full content of a knowledge base article |

### Manage Google Business Profile (21 tools, no fieldmask)

Act on the **live** Google profile behind a connected location, not on Local Falcon
report data. All are keyed on `place_id` and require the location to be linked to a
Google account (`POST /v1/locations/` with `gbp_linked`). Endpoints live under
`API_BASE_V2/gbp/*`.

Reads (15) — `{ readOnlyHint: true }`:

| Tool | Endpoint |
|---|---|
| `getLocalFalconGbpProfile` | `gbp/location` |
| `getLocalFalconGbpGoogleUpdates` | `gbp/google-updated` |
| `getLocalFalconGbpVerificationStatus` | `gbp/verification` |
| `getLocalFalconGbpAttributes` | `gbp/attributes` |
| `listLocalFalconGbpServices` | `gbp/services` |
| `getLocalFalconGbpPerformanceMetrics` | `gbp/metrics` |
| `listLocalFalconGbpPosts` | `gbp/posts` |
| `listLocalFalconGbpMedia` | `gbp/media` |
| `listLocalFalconGbpCustomerMedia` | `gbp/customer-media` |
| `listLocalFalconGbpReviews` | `gbp/reviews` |
| `listLocalFalconGbpActionLinks` | `gbp/links` |
| `searchLocalFalconGbpCategories` | `gbp/categories` |
| `searchLocalFalconGbpChains` | `gbp/chains` |
| `getLocalFalconGbpAvailableAttributes` | `gbp/attribute-metadata` |
| `getLocalFalconGbpAvailableActionTypes` | `gbp/action-types` |

Writes (6) — action-driven, all `{ destructiveHint: true }` because each group can delete:

| Tool | `action` values | Endpoints |
|---|---|---|
| `manageLocalFalconGbpPosts` | create, update, delete | `gbp/create-post`, `gbp/update-post`, `gbp/delete-post` |
| `manageLocalFalconGbpMedia` | create, update, delete | `gbp/create-media`, `gbp/update-media`, `gbp/delete-media` |
| `manageLocalFalconGbpReviewReplies` | reply, delete | `gbp/reply-review`, `gbp/delete-review-reply` |
| `manageLocalFalconGbpActionLinks` | create, update, delete | `gbp/create-link`, `gbp/update-link`, `gbp/delete-link` |
| `manageLocalFalconGbpServices` | add, remove, replace | `gbp/add-services`, `gbp/remove-services`, `gbp/replace-services` |
| `updateLocalFalconGbpProfile` | details, hours, status, attributes | `gbp/update-location`, `gbp/update-hours`, `gbp/update-status`, `gbp/update-attributes` |

**Wire format.** These endpoints take nested values as PHP bracket fields
(`attributes[0][name]`, `call_to_action[action_type]`, `names[0]`). `appendFormValue()`
in `localfalcon.ts` flattens objects and arrays into that shape, so tool schemas accept
ordinary objects/arrays and callers never build bracket keys by hand.

**Event and offer posts.** On `manageLocalFalconGbpPosts`, `event` and `offer` are free-form
objects (`z.record(z.any())`), so any shape is accepted and passed on. Their descriptions name
what the backend needs: an event has `title`, `start_date` and `end_date` (YYYY-MM-DD) and
optionally `start_time` and `end_time` (HH:MM); an `OFFER` post needs both `event` and `offer`,
the offer with at least one of `coupon_code`, `redeem_online_url`, `terms_conditions`.

**Confirmation tokens and human approval.** The API requires literal tokens on destructive
calls (`DELETE_POST`, `DELETE_MEDIA`, `DELETE_LINK`, `DELETE_REPLY`, `REPLACE_SERVICES`,
`SET_ATTRIBUTES`, and `CLOSED_PERMANENTLY` for status). `localfalcon.ts` still supplies
these — they are a wire-format detail, and asking the model for them would let a delete be
half-specified — but on their own they left the model able to satisfy the API's gate with
no human involved. `gbpConfirmation.ts` therefore enforces approval for exactly those seven
operations, and for an eighth that the API has no token for, before the client-layer call is
made.

The eighth is `CLEAR_OR_REPLACE_FIELDS`, enforced by this server only. On
`updateLocalFalconGbpProfile` with action `details` or `hours`, a field named in `clear` is
erased and a field named in `replace` is written wholesale (anything in it that is not sent is
removed). A call whose `clear` or `replace` names at least one field passes the gate before any
request is sent; `profileFieldWipe()` reads the two lists (comma-separated, trimmed, empty
entries ignored). That covers every service-list and category change made through this tool,
because the backend refuses to change `serviceItems` or `categories` unless `replace` names
them. A `details` or `hours` call with neither parameter is an ordinary merge edit and is not
gated. `REPLACE_SERVICES` on `manageLocalFalconGbpServices` is unchanged.


| Client | Gate |
|---|---|
| Declares `elicitation.form` (Claude Desktop/Code, VS Code, Cursor, Inspector) | `server.server.elicitInput()` shows the user an approval dialog; the call proceeds only on `accept` with `confirm: true`. If the dialog is unanswered for the elicit timeout, or the request fails, the SDK cancels it and the gate falls back to the token row below, marking the preview `approval_prompt: timed_out|failed`. No answer is never approval. Needed because the claude.ai connector proxy in front of Claude Code advertises elicitation but never delivers the request (observed on staging 2026-09-28). |
| No elicitation (ChatGPT today) | The tool returns `confirmation_required` with a summary, warning and a `confirmationToken` bound to a SHA-256 of the arguments. The identical call plus the token performs the action. Tokens are single-use, expire after 10 min, and are signed and bound to the API key rather than held by the session, because clients often reconnect between preview and approval. They are signed with a key derived from `OAUTH_REFRESH_TOKEN_SECRET`, so they survive restarts and work on every instance when it is set. Used tokens are remembered per process only. A token is used up only when accepted, so a mismatch leaves it valid. |
| Cannot send the token (request sources in `GBP_REPEAT_CONFIRM_SOURCES`, default `muse`) | The preview has no token and carries `confirm_by: "repeat_call"`. The identical call, sent again between 3 s (`REPEAT_MIN_GAP_MS`) and 10 min after the preview, performs the action. It is bound to the API key and a SHA-256 of the arguments, works once, and a repeat that comes too soon restarts the wait. An identical call after an approved one is previewed again with a note that the earlier one may have taken effect. Pending previews are held per process, so a restart, or a repeat that lands on another instance, means one more preview. A call that carries a non-blank token, valid or not, stays on the token row, and an approval by token or dialog clears any preview waiting for a repeat. |

**Why the third row exists, and what it gives up.** A client can run tool definitions it
captured before `confirmationToken` was added, with tooling of its own that refuses any
argument that is not in that copy. Without this rule no user of such a client could complete a
gated operation: every approved request came back as another preview. The repeat rule is weaker than a token, because a token
cannot be produced by repeating a call: an assistant that sent the same request twice, more
than 3 s apart, without asking would be approved. It is meant for an app that puts its own
approval prompt in front of every write, but it is selected by the request source the client
declares (`requestSource.ts`), which does not prove that. `GBP_REPEAT_CONFIRM_SOURCES=off`
turns it off without a code change. The
`gbp_confirm` analytics event records the route of each approval as `via`: `token`, `dialog`
or `repeat`.

Every write-tool schema carries `confirmationToken` (Zod v3 strips unknown keys, so it must
be declared). Gate results never set `isError` or `success:false`, so `withProfilePolicy`
passes them through unchanged on the ChatGPT profile. The elicitation is sent via
`server.server.elicitInput()` and never `ctx.sendRequest()`: with `enableJsonResponse: true`
a request tagged to the tool call's own response is never written, whereas an untagged one
rides the standalone GET stream. The dialog timeout defaults to 10 s on the HTTP/SSE
transports and 45 s on STDIO; `GBP_CONFIRM_TIMEOUT_MS` overrides both. Each session's
negotiated `elicitation` capability is logged at initialize (`[session] initialized by …`)
and every gate decision as `[gbp-confirm] …`, so two clients that behave differently can be
compared from the logs. Ungated actions (create, update, reply, add/remove services,
OPEN/CLOSED_TEMPORARILY, and profile detail or hours edits with no `clear` or `replace`) run as
before.

**camelCase exception.** `getLocalFalconGbpProfile` and `getLocalFalconGbpGoogleUpdates`
return Google's own resource unchanged, so their response fields are camelCase. Every
other GBP endpoint returns snake_case.

### Feedback (3 tools)

These tools send bug reports, feature requests and feedback to the Local Falcon team, and track their status. The team is emailed for every submission. They are registered on both profiles.

| Tool | Endpoint | Annotations (readOnly/openWorld/destructive) |
|---|---|---|
| `submitLocalFalconFeedback` | `POST /v2/feedback/submit/` (form) | false/false/false |
| `listLocalFalconFeedback` | `GET /v2/feedback/` | true/false/false |
| `getLocalFalconFeedback` | `GET /v2/feedback/{feedback_key}/` | true/false/false |

**Submit is never retried.** It calls `fetchWithTimeout` once, with no `withRetry`. Each submission emails the team and counts toward the account's 20-per-hour limit, so a retry after a timeout could create a duplicate. A 502 means a screenshot could not be stored and nothing was saved, so it is safe to resend. When `appVersion` is omitted, `meta[app_version]` defaults to `@local-falcon/mcp <version>`. The upstream `parameters` echo, which repeats the message, is removed from the result.

**Screenshots** (`feedbackScreenshots.ts`). MCP arguments are JSON, so image files arrive in three ways. Each one is converted into a data URI and sent as `screenshots_base64[]`:

| Input | Who uses it | Handling |
|---|---|---|
| `screenshotFiles` | ChatGPT uploads, via `_meta["openai/fileParams"]` | Downloads `{download_url, file_id, mime_type?, file_name?}`. The object must declare all four fields with only the first two required, because ChatGPT's scanner rejects any other shape. |
| `screenshotPaths` | STDIO clients only | Only in the schema when `getServer(..., { localFiles: true })` is called, which only `startStdioServer` does. Remote sessions never see the field. |
| `screenshotsBase64` | Any client | Plain base64 or a `data:` URI. |

All three sources share the API's own limits: at most 5 in total and 8 MB each. The type must be PNG, JPEG, GIF or WEBP, detected from magic bytes rather than the file name. Violations return a local `textError` before any request is made.

Downloads are server-side fetches of a caller-supplied URL, and OpenAI does not document the download host. So instead of a host allowlist, downloads are limited to https on public addresses:
- IP-literal hosts are checked up front.
- DNS names are checked inside the `https.Agent`'s `lookup`, which defeats rebinding.
- Redirects are followed manually, at most 3, and each hop is re-checked.
- Downloads time out after 15 s, the body is capped at 8 MB, and no credentials are sent.

On the normal profile this effectively accepts any public https image URL.

**ChatGPT 429.** `neutralFailure` has a rate-limit branch, so the 20-per-hour limit reads as "limit reached, wait" rather than the generic failure.

## Starter Prompts

**Starter prompts.** Normal profile only: ChatGPT ignores MCP prompts, and its starters are in the
plugin package (`chatgpt/plugin.json`). Five, approved by David on 2026-12-14: `scan-report-latest`,
`gbp-audit`, `competitor-comparison`, `reply-to-reviews`, `ai-visibility-audit`. Each has a title
and no arguments, and sends one user message. Claude shows them in the "+" menu and as `/`
commands in Claude Code. The wording is approved text, pinned by `starterPrompts.test.ts`: a change
needs approval first, then the test.

**Skill files are not served as MCP resources.** Claude does not read resources unprompted, Muse
never reads them, and each client already gets the skills its own way (the Claude plugin, the
ChatGPT package). The route where Claude loads a connector's skills is the Skills over MCP
extension (`skill://`), which needs protocol 2026-07-28; the SDK here speaks 2025-11-25.

## Tool Annotations

Every registered tool declares readOnlyHint, openWorldHint, and destructiveHint explicitly. Annotations describe behavior; they do not enforce authorization or replace user confirmation.

- Bounded Local Falcon account retrieval and connected GBP reads are read-only, closed-world, and non-destructive. Historical Google/public data provenance does not make a retrieval open-world.
- Arbitrary public business, category, and chain searches are open-world. Credit-consuming searches and separately metered lookups are also non-read-only and destructive.
- New scans and active campaign scheduling are non-read-only, open-world, and destructive because they cause public searches and existing-credit expenditure.
- Updates/removals of existing state are destructive even if reversible. In particular, campaign editing and pausing are not additive-only operations.
- Public GBP writes are non-read-only, open-world, and destructive. Bounded connected GBP reads do not inherit the write tools' open-world status.
- The seven previously flagged retrieval tools (scan report list/get, saved locations, campaign report list, account information, KB search, KB article get) use true/false/false in read-only/open-world/destructive order.

## Trusted ChatGPT Profile

The normal profile registers 63 tools and the ChatGPT profile 60; the public README states only that. The same MCP endpoint selects the ChatGPT tool set for authenticated sessions identified as chatgpt by the existing requestSource.ts attribution; other clients receive the normal profile. Bind the profile after authentication/session ownership checks and preserve it through supported session recovery. Reuse the existing attribution rather than adding another detector, route, or profile environment variable.

Only the three separately Stripe-metered On-Demand tools are excluded. Grid generation and the 2-existing-credit business search remain. ChatGPT KB search and direct retrieval share the hardcoded denylist 15, 16, 23, 37, 57, 81; articles 28, 50, and 58 remain accessible. Normal KB access is unchanged. ChatGPT failures are normalized, including HTTP-200 success:false responses, and account output cannot fall back to the whole raw account response.

Existing-credit use and neutral entitlement information are allowed; purchase, checkout, Auto Recharge, upgrade promotion, and separate monetary charges are not. A neutral informational link to https://www.localfalcon.com/pricing is permitted. Do not add quote infrastructure, KB hashes/allowlists/CMS schema, billing changes, or unrelated refactors.

**ChatGPT must never trigger a charge.** The ChatGPT plugin is approved and live (since 2026-10-15); there is no pending OpenAI submission, and the rules in this section apply to the live plugin. A ChatGPT session may spend existing credits and nothing else. This MCP profile and its sanitized responses do not prove that on their own: keeping Auto Recharge from firing for ChatGPT-driven work, scheduled campaigns included, is enforced in the backend (LF.api/LF.internal, owned by Pia), and LF.app's neutral OAuth entitlement messages are reviewed and deployed separately by Shaun/Pia. A change here that could lead to a charge needs that backend side confirmed first.

## Connecting a Google Account

A user who wants to add another Google account to their Local Falcon account gets a link to
open, as response data on replies the server already sends. No tool, description, input schema,
skill file or server instruction says anything about it; the block explains itself.

**The call.** `fetchLocalFalconGbpConnectLink(apiKey)` (`localfalcon.ts`) posts to
`/v2/google-connect/`: one attempt, no `withRetry`, a 5 second timeout. It goes through
`fetchWithTimeout`, so it carries `request_source` like every other call. It is not under
`/v2/gbp/` and does not use `gbpRequest`, because calls there count toward an account's Business
Profile limits. The reply holds `data.connect_url`, `data.expires_in` (seconds) and
`data.accounts` (the Google accounts already connected).

**The block** (`googleConnect.ts`). `googleConnectBlock(apiKey)` turns the reply into:

```json
{
  "connect_url": "https://app.localfalcon.com/oauth-v2/connect?t=…",
  "valid_for_minutes": 30,
  "connected": [{ "email": "…", "added": "…", "locations": 3 }],
  "how": "Only bring this up when the user asks to add or connect a Google account, asks why a listing of theirs is missing, or a Business Profile tool was refused for lack of access. Then give the user connect_url …"
}
```

`withGoogleConnect()` adds it as `connect_google_account`, the first key of the result, after any
ChatGPT sanitizing. The text is the same on both profiles and has no plan, pricing, upgrade or
purchase wording. `connected` entries carry only `email`, `added` and `locations`; anything else
the API sends about an account is left out. `valid_for_minutes` is `expires_in` in whole minutes,
and is left out when `expires_in` is not a number of at least 60.

| Reply | The block is added when |
|---|---|
| `viewLocalFalconAccountInformation` | `returnField` is absent or `user`. The link is asked for alongside the account call, never for `credits`, `subscription` or `credit package` |
| `searchLocalFalconKnowledgeBase` | the results (after the ChatGPT denylist) include an article in `GOOGLE_CONNECT_ARTICLE_IDS`, checked by `mentionsGoogleConnect()`. No link is asked for otherwise |
| `getLocalFalconKnowledgeBaseArticle` | the article asked for is in `GOOGLE_CONNECT_ARTICLE_IDS` (article 35). The link is asked for alongside the article |

**It fails silent.** `googleConnectBlock` never throws and returns `undefined` for every failure:
a 404 because the API does not have the endpoint, a 5xx, a timeout, a reply that is not JSON,
`success: false`, or a `connect_url` that fails `isConnectUrl()`. The reply then goes out exactly
as it would have without this feature, and a reply whose own call failed never gets a block. So
the server can be deployed before the endpoint exists, and removing the endpoint removes the
block with no change here. The cost of a failing endpoint is up to 5 seconds added to those three
replies.

**`isConnectUrl()` is the only gate on the link.** It accepts https on host `app.localfalcon.com`
with path `/oauth-v2/connect` and nothing else: no other port, no sign-in details in the address,
no whitespace or control characters, at most 2,048 characters. Nothing that fails it is ever
shown to a user or written into a message.

**Refusals on the ChatGPT profile** (`gbpNotLinkedText`, `chatgptPolicy.ts`). When a
`GBP_NOT_LINKED` refusal carries a `gbp_connect_url` that passes `isConnectUrl()`, three texts
end with a sentence that gives the link. `not_managed` says a different Google account can be
added; `no_permission` and `reauth` say access can be renewed by choosing the same Google
account. Both end with the link itself.

| `gbp_link_status` | With a valid link |
|---|---|
| `not_managed` | The not-connected text, then the sentence |
| `no_permission`, `reauth` | "…needs to be renewed.", then the sentence. The "Reconnect Local Falcon in this app and sign in with Google again." sentence is dropped |
| `no_google`, `importing`, `invalid_place_id`, unknown, none | Unchanged; the link is not used |

**The link is never recorded.** It works for 30 minutes for whoever holds it, so
`redactConnectLinks()` (`telemetry/fingerprint.ts`) replaces its signed part with `[redacted]`
in every body and error text the analytics recorder stores. What the client receives is not
changed.

Without the field, or with a value that fails `isConnectUrl()`, every text is byte for byte what
it was before. The normal profile needs no code for this: it passes LF.api's own message through
(`parseApiError`), and that message carries the link when LF.api sends one.

## Valid Enum Values

All enum values are validated via Zod schemas in `server.ts`.

### Platform

**`runLocalFalconScan`:**
`google`, `apple`, `gaio`, `chatgpt`, `gemini`, `aimode`

**Filter/list tools (`listLocalFalconScanReports`, `listLocalFalconTrendReports`, `listLocalFalconAutoScans`):**
`google`, `apple`, `gaio`, `chatgpt`, `gemini`, `grok`, `aimode`. `grok` is a filter value only: the scan tool does not offer it.

**`searchForLocalFalconBusinessLocation`:**
`google`, `apple`

**Campaigns (`platforms` on `createLocalFalconCampaign` and `updateLocalFalconCampaign`):**
`native`, `google`, `apple`, `gaio`, `chatgpt`, `gemini`, `aimode` — comma-separated, validated by
`normalizeCampaignPlatforms()` in `server.ts`. `native` is each location's own map platform (Google,
or Apple for Apple listings) and is the API default, so a campaign created without `platforms` scans
maps only. The campaign runner silently drops unknown values and LF.api create rejects them, so the
MCP rejects them before any request. Create sends the field as `platform` (singular,
`LF.api methods/v2/campaigns/create.php`); update sends `platforms`.

### Campaign Keyword Type and Per-Location Settings (create)

`keywordType` (`traditional`, `ai`, `both`; API default `both`) is sent as `keyword_type`.
Traditional keywords run only on map platforms and AI keywords only on AI platforms, so a mismatch
with the location's platforms produces no scans.

`locationSettings` is an array of `{ placeId, gridSize?, radius?, measurement?, platforms? }`.
`buildCampaignLocationSettings()` in `server.ts` validates it before any request (each placeId must be
in `placeId`, no duplicates, at least one override, known platforms) and turns it into the JSON LF.api
reads as `location_settings`: an object keyed by Place ID with exactly the keys `grid_size`, `radius`,
`measurement`, `platforms`. LF.api rejects any other key, so don't rename them.

### Campaign Keyword Placeholders

Campaign keywords may contain placeholders the runner fills per location at run time
(`LF.internal methods/v3/campaigns/run.php`): `{category}` (first category on the profile),
`{city}`, `{locality}`, `{state}`, `{state_code}`, `{zip}`, `{country}` (country *code*). A
placeholder with no saved value becomes empty; a location with no category keeps the literal
`{category}`. Keywords are split on commas, so `{category} in {city}, {state_code}` becomes two
keywords. The shared description text is `KEYWORD_PLACEHOLDERS` in `server.ts`.

### Grid Size

**`runLocalFalconScan`:**
`3`, `5`, `7`, `9`, `11`, `13`, `15`

**Filter/list tools (`listLocalFalconScanReports`, `listLocalFalconAutoScans`) and `createLocalFalconCampaign`:**
`3`, `5`, `7`, `9`, `11`, `13`, `15`, `17`, `19`, `21`

**`getLocalFalconCompetitorReports`:**
`3`, `5`, `7`, `9`, `11`, `13`, `15`

### Measurement
`mi`, `km`

### Frequency (campaigns, `CAMPAIGN_FREQUENCIES` in `server.ts`)
`one-time`, `daily`, `weekly`, `biweekly`, `monthly`, `every-2-weeks`, `every-3-weeks`, `every-4-weeks`

### Reviews Analysis Frequency
`one_time`, `daily`, `weekly`, `two_weeks`, `three_weeks`, `four_weeks`, `monthly`

### Guard Report Status
`protected`, `paused`

### Account Return Field
`user`, `credit package`, `subscription`, `credits`

## Fieldmask Support

All 20 get/list tools accept an optional `fieldmask` parameter — a comma-separated string of field names to return from the API.

### Syntax
- Dot notation for nested fields: `location.name`, `statistics.metrics.primaryBusiness`
- Wildcards for arrays: `scans.*.arp`, `businesses.*.name`
- Passed to the API as either a URL query parameter (`fieldmask=...`) or a FormData field (`fieldmask`), depending on the endpoint pattern

### Implementation
In `server.ts`, the `fieldmask` parameter is defined as `z.string().nullish()` on every get/list tool schema. It is passed through `handleNullOrUndefined()` to the corresponding `localfalcon.ts` function, which appends it to the request only when non-empty.

### Several reports in one call

The five single-report tools take up to 50 comma-separated report keys in `reportKey`
(`REPORT_KEYS_PATTERN`, `reportPayload.ts`): `getLocalFalconReport`, `getLocalFalconTrendReport`,
`getLocalFalconCompetitorReport`, `getLocalFalconKeywordReport` and `getLocalFalconLocationReport`.
More than one key is one upstream request, `POST /v1/<type>/?report_key=k1,k2`
(`fetchLocalFalconReportsByKeys`, 60 s timeout), and LF.api applies the fieldmask to each report.
The reply is `{count, requested, reports[], processing[], unavailable[], not_processed[]}`;
`severalReportsResult()` puts a `notes` array in front saying what to do about each non-empty
list. `severalReports()` in `server.ts` is the one path all five tools use.

| Tool | Endpoint | Fields sent when no fieldmask is given |
|---|---|---|
| `getLocalFalconReport` | `reports` | `REPORT_SUMMARY_FIELDMASK` |
| `getLocalFalconTrendReport` | `trend-reports` | `TREND_SUMMARY_FIELDMASK` |
| `getLocalFalconCompetitorReport` | `competitor-reports` | `COMPETITOR_SUMMARY_FIELDMASK` |
| `getLocalFalconKeywordReport` | `keyword-reports` | `KEYWORD_SUMMARY_FIELDMASK` |
| `getLocalFalconLocationReport` | `location-reports` | `LOCATION_SUMMARY_FIELDMASK` |

The default field lists are key figures, because 50 full reports would be several megabytes. A
fieldmask that names `data_points` at any depth is refused before any request. A list carries no
widget metadata, and the heatmap shows a one-line message for one. One key takes each tool's
single-report path unchanged. LF.api must have multi-key support deployed for that endpoint;
without it the call returns an error. The wording the four other tools share is
`SEVERAL_REPORT_KEYS` in `server.ts`.

## Parameter Naming Conventions

Parameters use **camelCase** in the Zod schemas (server.ts) and are converted to **snake_case** when sent to the API (localfalcon.ts):

| Server (camelCase) | API (snake_case) |
|---|---|
| `placeId` | `place_id` |
| `reportKey` | `report_key` |
| `campaignKey` | `campaign_key` |
| `gridSize` | `grid_size` |
| `startDate` | `start_date` |
| `endDate` | `end_date` |
| `nextToken` | `next_token` |
| `aiAnalysis` | `ai_analysis` |
| `reviewsKey` | `reviews_key` |
| `guardKey` | `guard_key` |
| `returnField` | `return` |
| `runDate` | `run` |

## API Versions

The Local Falcon API has two base URLs used by `localfalcon.ts`:

- **v1** (`https://api.localfalcon.com/v1`): Reports, trend reports, keyword reports, location reports, competitor reports, campaign list/detail, guard list/detail, grid, result, search, places, reviews, knowledge base
- **v2** (`https://api.localfalcon.com/v2`): Run scan, locations search/add, guard add/pause/resume/delete, campaigns create/update/run/pause/resume/reactivate, account, knowledge base, feedback submit/list/get, google-connect (the link that connects a Google account)

Public API documentation: [docs.localfalcon.com](https://docs.localfalcon.com)

### List Pagination

The v1 list tools (`reports`, `trend-reports`, `autoscans`, `location-reports`,
`location-groups`, `keyword-reports`, `competitor-reports`, `campaigns`, `guard`, `locations`) expose
`limit` (1–100; `listLocalFalconLocationGroups` allows 1000 and
`listLocalFalconGuardReports` requires at least 3). Before this, `limit` was hardcoded to
`DEFAULT_LIMIT`, so every list was capped at 10 rows per call.

Parameters are sent as `FormData` to the trailing-slash path (`/v1/reports/`), matching the
OpenAPI spec (`docs.localfalcon.com/openapi.yaml`). Measured against the live API, it reads
`limit` and `next_token` equally from the query string, a urlencoded body, or a multipart
body; its `parameters` response field echoes what it received.

Pages are returned whole and never trimmed client-side, because any rows past `limit` would
be skipped by the `next_token`.

**Reviews (`listLocalFalconGbpReviews`).** `gbp/reviews` returns at most 50 reviews per location
whatever `limit` asks for (the schema still accepts 1 to 100 and the value is sent as given),
and a `next_token` works only with a single Place ID. `withReviewPaging()` (`gbpResults.ts`)
adds response data so a page is not taken for the whole list: each location that has a
`next_token` gains a `note` (reviews shown, the profile's total, how to get the next page), and
a requested `limit` above 50 adds `data.page_size_note`. `total_reviews` is the profile's total,
not the total after a rating or unanswered filter, so the note never says "N of M". A reply with
nothing to add is returned as it came.

## Memory Budget

The server OOM-cycled on Render roughly every 50 hours. Two causes, both measured:

**1. V8's heap ceiling, not the container's.** With no `--max-old-space-size`, V8 defaults to
~2 GB *regardless of container size* — so a 16 GB instance still died at ~2 GB with ~14 GB
unused. The `Dockerfile` now sets `NODE_OPTIONS=--max-old-space-size=12288`. Lower it for a
smaller instance, keeping it under the container limit so V8 GCs rather than the kernel
OOM-killing.

**That flag only applies when the server runs on Node.** Production runs on Bun through Render's
native runtime, not from the `Dockerfile` (which starts `node /app/dist/index.js`), so the
`Dockerfile`'s `NODE_OPTIONS` does not apply there. Bun does not honour `--max-old-space-size`,
and the `heap_size_limit` it returns from `v8.getHeapStatistics()` is its own figure: it does not
change with the flag and is not the container's memory limit.

**2. Unbounded session count × ~1.3 MB per session.** `getServer()` builds a fresh `McpServer`
with the normal profile's tool registrations per session, historically measured at ~1.28 MB retained. This cannot be shared:
`Protocol.connect()` throws *"Already connected to a transport… use a separate Protocol instance
per connection."* Session creation had no cap — a re-initializing client abandons its previous
session, and auto-recovery mints another up to 5×/min/key — while retention was 8 h.

| Control | Default | Env var |
|---|---|---|
| Hard session cap; at the cap the least-recently-active session is evicted and its transport closed | 2000 | `MAX_SESSIONS` |
| Idle time before a session is swept | 1 h | `SESSION_INACTIVITY_TIMEOUT_MS` |
| Sweep frequency (must be well under the timeout) | 5 min | `INACTIVITY_CHECK_INTERVAL_MS` |
| Full request/response body logging | off | `DEBUG_PAYLOAD_LOGGING` |
| The instance's memory limit in MB, for the memory warning and `/healthz` | unset: the runtime's own figure, else unknown | `MEMORY_LIMIT_MB` |

These are the defaults in `index.ts`. A deployment can override each one through its env var, so
read the values in force from `/healthz` (`maxSessions`, `sessionInactivityTimeoutMs`) rather than
assuming the defaults.

Verified by A/B under a 128 MB heap: with the cap disabled the server died of a heap OOM after
~81 initializes; with `MAX_SESSIONS=25` it survived 240, plateauing at 25 sessions and 33% heap.

**`SessionManager.remove()` now closes the transport.** It previously only deleted map entries,
leaving the SDK's per-stream keep-alive timer, stream controller and Express response reachable.
Only the inactivity checker closed explicitly; every other path leaked. Two orphan paths were
also closed: the SSE handler registers the session before `server.connect()` and did not clean up
if connect threw, and the DELETE handler relied on the SDK's `finally`, which is skipped when its
own validation rejects the request.

**Legacy SSE disconnects under Bun.** Bun's `node:http` does not emit `close` on the response
when a `GET /sse` client disconnects, so the SDK never closed the transport, and the runtime kept
the response (and through its listener the transport and whole `McpServer`) reachable even after
eviction. Three controls address this: the SSE handler also removes the session on socket
`close`; `detachTransport()` clears a closed transport's `onclose`/`onmessage`/`onerror` once
`close()` settles, so a retained transport cannot reach its server; and `sharedSchema()` in
`server.ts` reuses each tool's Zod input schema across sessions, keyed by profile, `localFiles`
and tool name. **Never build a tool schema from per-session state** — it would be shared. The
~1.28 MB per-session figure above pre-dates schema sharing and has not been re-measured here.

**`BoundedEventStore` (`eventStore.ts`)** replaces the SDK's example `InMemoryEventStore`, which
has no cap, TTL or eviction — its own header says "not for production use" — and whose
`replayEventsAfter` copies and sorts *every* stored event on each reconnect. The replacement keeps
events per stream in ring buffers (256/stream, 1024/store, oldest-first eviction) so replay cost
is bounded by the cap rather than by history. Its fill path is currently gated off by
`enableJsonResponse: true`, so this is closing a latent cliff rather than an active leak.

**`/healthz` reports memory** — `rssMb`, `heapUsedMb`, `heapTotalMb`, `heapLimitMb`, `externalMb`,
`heapUsedPctOfLimit`, `limitMb` and `rssPctOfLimit` under `memory`, plus `transports`,
`maxSessions` and buffered-event totals. Previously it reported only uptime and a session count,
which was not enough to tell a leak from a high baseline. Under Bun, `heapLimitMb` is Bun's own
figure and not the container's limit (see above), so on the hosted server `heapUsedPctOfLimit`
does not show how close the instance is to running out of memory. `rssPctOfLimit` does, when the
limit is known.

**The memory limit and the warning (`memoryLimit.ts`).** `memoryLimitBytes()` resolves the limit
in this order:

1. `MEMORY_LIMIT_MB`, when it is a positive number.
2. `process.constrainedMemory()`, when the runtime has it and it returns a positive value below
   the machine's total memory. With no container limit Node returns 0 and Bun returns the
   machine's total (both seen locally), and neither counts as a limit.
3. Otherwise unknown. The machine's total memory is never used as a stand-in, and cgroup files
   are not read.

`/healthz` shows the result as `memory.limitMb` and `memory.rssPctOfLimit`; both are `null` when
the limit is unknown. Every sweep (`INACTIVITY_CHECK_INTERVAL_MS`) logs one `[Memory]` warning
when memory is at or above 80%: of resident memory against the limit when the limit is known,
otherwise of the heap against V8's limit as before. With a known limit the heap figure no longer
triggers a warning on its own. Whether Bun reports the container's limit on the hosted server has
not been checked there; if `/healthz` shows `limitMb: null`, set `MEMORY_LIMIT_MB` to the
instance's memory.

**Session auto-recovery (`attemptSessionRecovery`) works for sessions this process removed.** An
earlier note here said it always returned 404. That is no longer true under SDK 1.31; the
"authenticated HTTP session profiles" test in `chatgptProfile.test.ts` pins it. When a session is
removed (idle sweep, eviction at the cap, transport close), `SessionManager` keeps an in-memory
binding for 24 h: a hash of the API key, the request source and the profile. A later `POST /mcp`
naming that session ID with the same Bearer token re-checks the key against the API, rebuilds the
transport under the same session ID and answers the request with `200`. Requests that arrive
together for the same removed session share one recovery.

| Request for a session that is not live | Response |
|---|---|
| Same key, binding retained, same profile | `200`, session rebuilt with its original profile |
| No binding: unknown ID, or the process restarted (every deploy) | `404`, client must send a new `initialize` |
| A normal-profile session whose caller is now identified as ChatGPT | `404`, client must send a new `initialize` |
| A different API key | `403` |
| More than 5 recoveries for one key in a minute | `429` |
| Key rejected by the API | `401` |

The rebuilt transport is still marked initialized by writing the SDK's private
`_webStandardTransport` fields, because the SDK has no public way to resume a session. An SDK
upgrade can break that, and the test above is the guard. The `GET /mcp` path calls the same
function but has no test.

**Request IDs must be unique among a session's in-flight requests.** The SDK transport routes each
reply to its HTTP response by JSON-RPC id, so two requests in flight on one session with the same
id leave one of them unanswered until the client gives up. The protocol forbids reusing an id
within a session, so this is a client fault. It is most likely to show right after a recovery,
which releases the waiting requests at the same moment.

## Release & Deployment

| Component | Details |
|---|---|
| npm auto-publish | GitHub Action (`.github/workflows/npm-publish.yml`) triggers on GitHub release creation |
| MCPB packaging | `manifest.json` (v0.3 spec) + `.mcpbignore` + `mcpb pack . local-falcon-mcp.mcpb` |
| OAuth 2.1 | Working end-to-end for remote transports (SSE, HTTP). RFC 8414 / RFC 9728 / RFC 7591 |
| Skills | Two skills under `plugins/local-falcon/skills/`: `local-falcon-mcp` (tool usage) and `local-falcon` (strategy). The only copy in the repo |
| Claude plugin | `plugins/local-falcon/`: manifest (`.claude-plugin/plugin.json`), server address (`.mcp.json`), skills, README, LICENSE, icon. `pluginLayout.test.ts` checks the layout |
| ChatGPT package | `npm run build:chatgpt` writes a ZIP to `out/chatgpt-plugin/`. It has its own version. See "ChatGPT Package" below |
| MCP Registry name | `mcpName` in `package.json`: `com.localfalcon/mcp` |

### Releasing

A release publishes the npm package and the desktop bundle. It does not deploy the hosted server.

1. Bump the version in all four version files: `package.json` and `package-lock.json`
   (`npm version <x.y.z> --no-git-tag-version` updates both), `manifest.json` and
   `plugins/local-falcon/.claude-plugin/plugin.json`. Update the **Version** line at the top of
   this file too; the check does not read it.
2. Run `node scripts/check-versions.mjs`. It exits 1 and names any file that disagrees. CI
   (`.github/workflows/ci.yml`) runs the same check on every pull request.
3. Merge to `main`.
4. Create the GitHub release on that merge commit with a tag that is exactly `v` + the version
   (`v1.4.22` for `1.4.22`). The release workflow's `verify` job runs
   `check-versions.mjs --tag <tag>` first, and both the npm publish and the bundle jobs wait for
   it, so a tag that does not match fails before anything is published.

The ChatGPT package is not part of a release. Its version is in `chatgpt/plugin.json`, the check
does not read it, and it changes only when a new package is built for upload.

`mcpName` in `package.json` is the server's name in the MCP Registry. The registry reads it from
the published npm package and it must equal the name in the registry entry, so do not change it
once a version carrying it has been published.

An npm version cannot be replaced once published. If a release goes wrong part-way, do not move
or re-create the tag: fix forward with the next version. Do not rename
`.github/workflows/npm-publish.yml` or its `publish` job, and keep its `id-token: write`
permission: npm Trusted Publishing is bound to them.

### ChatGPT Package

`scripts/build-chatgpt-plugin.mjs` (`npm run build:chatgpt`) builds the ChatGPT plugin package
from the same skill files the Claude plugin ships. It only writes a ZIP; uploading it is a
separate, manual step.

| In the package | From |
|---|---|
| `.codex-plugin/plugin.json` | `chatgpt/plugin.json`: the listing (name, version, description, keywords, capabilities, prompts) |
| `.mcp.json` | `chatgpt/mcp.json`, byte for byte |
| `skills/local-falcon/**`, `skills/local-falcon-mcp/**` | `plugins/local-falcon/skills/**`, with the marked block removed |

Nothing else goes in: no `.claude-plugin`, README, LICENSE or `assets`. Text files are written
with LF line endings, so a Windows build equals a Linux build. The output is
`out/chatgpt-plugin/<package name>-<version>.zip` plus `entries.txt`; `out/` is git-ignored and is
not in npm's `files`.

**The marked block.** Each `SKILL.md` holds one block between `<!-- outside-chatgpt:start -->`
and `<!-- outside-chatgpt:end -->`, with the wording that is right only for other clients (adding
credits, changing plans, automatic recharge). `stripOutsideChatgpt()` removes it, markers
included, when the package is staged. No other skill file may hold a block, and an unpaired or
nested marker fails the build. Everything outside the block must read correctly on its own,
because that is all ChatGPT gets. `skillsCompliance.test.ts` checks the repo copy and the built
copy.

**The server address must not change.** `chatgpt/mcp.json` names
`https://mcp.localfalcon.com/mcp`, and the script refuses a file that differs by a byte. OpenAI
does not support changing a published plugin's server address, and the widget's web address is
derived from that string. The Claude plugin's `.mcp.json` names the root address,
`https://mcp.localfalcon.com`, to match the connector listing; the two files are separate on
purpose.

**What the script refuses** (`validateChatgptPackage()`: one message per problem, and nothing is
written):

- a missing or changed server file, or a manifest that does not point at it
- a package name other than the published one
- a version already uploaded (`USED_VERSIONS`; add each one after its upload) or not `x.y.z`
- an icon path that names no file in the package or is not square
- listing texts over their limits (description, display name, keywords, capabilities, prompts)
- an entry name with a backslash or a leading `/`, or a top-level name other than `.codex-plugin`,
  `.mcp.json` and `skills`
- anything from `.claude-plugin`, an `.app.json`, or an OS file such as `Thumbs.db` or `.DS_Store`
- a marker, or wording meant only for other clients, left in a skill file
- a skill folder whose name differs from the `name` its `SKILL.md` declares
- a carriage return or another stray control character in a text file

**Review material stays out of the repo.** Test cases, the demo link and release notes are merged
into the manifest only when the script is given `--review-file <path>`, from a file kept outside
the repo. A review file holding `test_credentials` or `reviewer_instructions` is refused.

### MCPB Build
```bash
npm run build                          # Compile TypeScript to dist/
mcpb validate manifest.json            # Validate manifest
mcpb pack . local-falcon-mcp.mcpb      # Create .mcpb bundle
```

## Development

### Prerequisites
- Node.js 20+ (the locked `marked`, `@modelcontextprotocol/ext-apps` and `@hono/node-server` require it; `package.json` `engines` and `manifest.json` say the same)
- TypeScript 5.8+
- Bun, for the `start*`, `inspector` and `test` scripts (they call `bun`). The built `dist/index.js` runs on Node alone.

### Setup
```bash
npm install
cp .env.example .env.local
# Add your LOCAL_FALCON_API_KEY to .env.local
```

### Build & Type Check
```bash
npx tsc --noEmit         # Type check only (strict mode, zero warnings expected)
npm run build             # Build to dist/ (uses --noCheck for speed)
npm run build:chatgpt     # Build the ChatGPT package ZIP to out/chatgpt-plugin/ (see "ChatGPT Package")
```

### Run
```bash
npm run start             # STDIO mode (default)
npm run start:sse         # SSE mode with OAuth
npm run start:http        # HTTP mode with OAuth
npm run start:HTTPAndSSE  # Both SSE and HTTP
```

### Inspect
```bash
npm run inspector         # Launch MCP Inspector UI
```

### Docker
```bash
npm run docker:build
npm run docker:run
```

### TypeScript Configuration
- Target: ES2022
- Module: NodeNext
- Strict mode enabled
- Output: `./dist`

## Project Constants

| Constant | Value | Location |
|---|---|---|
| `DEFAULT_LIMIT` | `"10"` | server.ts — page size sent when a list tool's `limit` is omitted |
| `MAX_TOOL_INPUT_ELEMENTS` | `5000` | server.ts — most array items plus object keys in one tool call's arguments (the SDK's `maxToolInputElements`); a call over it is refused before its schema or handler runs |
| `DEFAULT_TIMEOUT_MS` | `30000` | localfalcon.ts |
| `LONG_OPERATION_TIMEOUT_MS` | `60000` | localfalcon.ts |
| `MAX_RETRIES` | `3` | localfalcon.ts |
| `INITIAL_RETRY_DELAY_MS` | `1000` | localfalcon.ts |
| `RATE_LIMIT_MAX_REQUESTS` | `5` | localfalcon.ts |
| `RATE_LIMIT_WINDOW_MS` | `1000` | localfalcon.ts |

## File Reference

| File | Purpose |
|---|---|
| `index.ts` | Entry point — transport selection, session management, Express app, OAuth routes |
| `server.ts` | MCP server factory — `getServer()` with session-selected tool registrations |
| `localfalcon.ts` | API client — fetch functions, rate limiter, retry logic, types |
| `serverInfo.ts` | Server title, one-line description, website, icon and instructions sent at `initialize`; the registration logo address |
| `gbpConfirmation.ts` | Human approval gate for destructive GBP writes — elicitation dialog, else preview → single-use argument-bound token, or an identical repeat call where the client cannot send one |
| `gbpResults.ts` | Response data for GBP tools: an error naming which review replies posted, and the note that more review pages exist |
| `googleConnect.ts` | Response data: the link that connects another Google account, added to account information and to the Knowledge Base article about it. Fails silent |
| `starterPrompts.ts` | Starter prompts (normal profile only) |
| `feedbackScreenshots.ts` | Validates feedback screenshots (ChatGPT uploads, STDIO paths, base64) into data URIs; public-address-only downloads |
| `eventStore.ts` | Bounded resumability buffer — replaces the SDK's unbounded example store |
| `memoryLimit.ts` | Resolves the instance's memory limit (`MEMORY_LIMIT_MB`, else the runtime's figure) and builds the memory-pressure warning |
| `requestSource.ts` | Resolves which client is calling; carries it in AsyncLocalStorage for `request_source` |
| `oauth/` | OAuth 2.1 implementation (authorization, tokens, PKCE, client registration) |
| `package.json` | Package config, scripts, dependencies |
| `manifest.json` | MCPB Desktop Extension manifest (v0.3 spec) — tools, icons, user_config |
| `.mcpbignore` | Exclusion patterns for MCPB bundle creation |
| `tsconfig.json` | TypeScript compiler configuration |
| `.env.example` | Environment variable template |
| `Dockerfile` | Container build configuration |
| `plugins/local-falcon/` | The Claude plugin. `.claude-plugin/plugin.json` (manifest), `.mcp.json` (the remote server address), `skills/` (`local-falcon-mcp` and `local-falcon`, the only copy of the skills), `README.md`, `LICENSE`, `assets/icon.png` |
| `chatgpt/` | The ChatGPT package's public manifest (`plugin.json`, with its own version) and server file (`mcp.json`) |
| `scripts/build-chatgpt-plugin.mjs` | Builds the ChatGPT package ZIP from `chatgpt/` and the plugin's skills (`npm run build:chatgpt`) |
| `scripts/check-versions.mjs` | Checks that every version file agrees, and optionally a release tag |
| `assets/icons/` | Icons for the desktop bundle, and `server-icon-64.png`, the server icon that `serverInfo.ts` carries inline |
| `.github/workflows/` | CI on pull requests; npm publish and the desktop bundle on GitHub release |
| `vite.ui.config.ts` | Vite build config for MCP App UI entries |
| `ui/geogrid-heatmap/` | Geo-grid heatmap MCP App — interactive Google Maps widget |
| `_spec/` | Internal development specs (gitignored, not published) |

## MCP Apps

The server includes MCP App support via `@modelcontextprotocol/ext-apps`. Apps are interactive HTML widgets embedded in AI clients.

### Geo-Grid Heatmap

An interactive Google Maps widget that visualizes geo-grid scan data with colored rank pins, metrics bar, and clickable detail panels.

| Component | Details |
|---|---|
| Source | `ui/geogrid-heatmap/` (index.html, main.ts, styles.css) |
| Build | `npm run build:ui` → `dist/ui/geogrid-heatmap/index.html` (~230 KB single-file) |
| Google Maps API Key | Set `GOOGLE_MAPS_API_KEY` env var at build time (GCP project `lf-mcp-apps`) |
| Resource URI | `ui://reports/geogrid-heatmap/v1.4.17` (compatibility alias: `ui://reports/geogrid-heatmap/v1.4.16`) |
| Linked Tool | `getLocalFalconReport` (via `registerAppTool` with `_meta.ui.resourceUri`) |
| Widget Data | Completed grid data is delivered directly in report tool result metadata; the widget makes no report-data resource reads |

### Build

```bash
GOOGLE_MAPS_API_KEY=your-key npm run build:ui
```

The `build` script runs both TypeScript compilation and UI builds.

## ChatGPT MCP Connector Compatibility

### OAuth 2.1 Requirements (ChatGPT-specific)

ChatGPT MCP connector compatibility requires the following OAuth settings:

| Requirement | Detail | File |
|---|---|---|
| **Scopes aligned** | Both `.well-known/oauth-authorization-server` and `.well-known/oauth-protected-resource` must advertise `["api", "offline_access"]` | `index.ts` |
| **Token response scope** | Token endpoint must return `scope: "api offline_access"` matching the requested scope — mismatches cause re-auth loops | `oauth/routes.ts` |
| **`refresh_token` grant** | `grant_types_supported` must include `"refresh_token"` | `index.ts` |
| **Widget domain** | `_meta.ui.domain` required on MCP App resources — without it, ChatGPT loops OAuth on tool calls. The value is hard-coded in `server.ts` in Claude's format, `{hash}.claudemcpcontent.com`, and the same value is served to both profiles (`chatgptProfile.test.ts` pins it). The ChatGPT-style `….oaiusercontent.com` form is not used | `server.ts` |

### MCP Apps Bridge Differences (ChatGPT vs Claude)

ChatGPT's MCP Apps bridge delivers tool results differently from Claude's:

**Claude:** `ontoolresult` receives `{content: [{type: "text", text: "single-encoded JSON"}]}`

**ChatGPT:** `ontoolresult` receives `params` from `ui/notifications/tool-result` with TWO paths:
- `content[0].text` — **double-encoded**: JSON string wrapping a `{text: "json"}` envelope
- `structuredContent.text` — **single-encoded**: clean JSON string (preferred)

**Parsing strategy in `main.ts` (priority order):**
1. **Tier 0:** `result.structuredContent.text` → `JSON.parse()` (ChatGPT clean path)
2. **Tier 1:** `result.content[]` array → find `type: "text"` block → `JSON.parse(block.text)` (Claude path)
3. **Tier 2:** `result.text` as string → `JSON.parse(result.text)` (simple text wrapper)
4. **Tier 3:** `result.data` or raw `result` (generic fallback)
5. **Double-encoding unwrapper:** If result has no `report_key` but has `text` string → `JSON.parse(reportData.text)`

### `_meta: null` Workaround (Critical for ChatGPT)

The MCP SDK's `server.resource()` serializes `_meta` as `null` in JSON-RPC responses. ChatGPT's bridge Zod schema requires `_meta` to be an object — `null` fails validation, causing `readServerResource` to time out.

**Fix:** `patchNullMeta()` in `main.ts` — a recursive function that replaces `_meta: null` with `_meta: {}` at any depth. Installed as a monkey-patch on `window.addEventListener` before `new App()`. Safe for Claude — Claude's responses have `_meta` as an object or absent, never `null`.

### Google Maps API Key — ChatGPT Referrer

The Maps JavaScript API key (GCP project `lf-mcp-apps`) must allow ChatGPT's widget sandbox as an HTTP referrer:

| Referrer | Purpose |
|---|---|
| `*.oaiusercontent.com/*` | ChatGPT widget sandbox |
| `*.web-sandbox.oaiusercontent.com/*` | ChatGPT specific sandbox subdomain |
| `*.claudemcpcontent.com/*` | Claude widget sandbox |
| `*.localfalcon.com/*` | Production + dev |

### OAuth Browser State Issue

ChatGPT's OAuth dialog enters an infinite React render loop in normal Chrome sessions due to stale React Router state. **Incognito mode works reliably.** This is a ChatGPT frontend bug.

### Error Handling in Tool Responses

ChatGPT-facing Local Falcon failures are normalized for both non-2xx responses and HTTP-200 payloads with `success:false`. Do not return raw upstream commerce HTML, purchase/checkout links, or upgrade prompts. Use authoritative credit requirements/balances only when present; otherwise use the neutral insufficient-credit fallback. Normal-profile behavior is preserved.

**A refusal is always an error.** Every case below returns `isError`, and `gbpRequest` throws for
every refusal: the six Business Profile write tools return what it returns after the approval gate
has passed, so a normal result would make a refused edit look done.

One refusal arrives inside a successful reply. `gbp/reply-review` answers HTTP 200 with
`success: true` even when replies were refused; the outcome is in `data.failed` and
`data.results`. `replyOutcomeResult()` (`gbpResults.ts`) turns any reply with `data.failed`
above 0 into an error on both profiles. Its first lines give the counts, then one line for each
reply that was not posted, with a reason taken from the entry's `error` code, never from its
`message`, then the review IDs that were posted (they are live and must not be sent again). The
failures come first so they survive when a recorder keeps only the start of an error text. The
upstream JSON follows after a blank line. A fully posted call returns the JSON exactly as before.

**Error text is load-bearing.** `isRetryableError` (`localfalcon.ts`) and the heatmap's
`isPermissionError` (`ui/geogrid-heatmap/report-loader.ts`) match on message wording. Change
wording only for a named case, and keep the tests that pin the old markers.

**Normal profile (`parseApiError`, `localfalcon.ts`).** LF.api's machine-readable reason
(`code_desc`, or the older `error` field) and `gbp_link_status` ride on the error as `codeDesc`
and `gbpLinkStatus`. The message changes only for these cases, checked in this order:

| Case | Message |
|---|---|
| `code_desc` `GBP_QUOTA_EXCEEDED`, any status | Google is limiting requests; wait about a minute |
| `GBP_NOT_LINKED` | LF.api's own message alone. For `gbp_link_status` `not_managed`, `no_google` or `importing`, `gbpRequest` appends "This is expected, not a fault: …" |
| `GBP_REAUTH_REQUIRED` carrying LF.api's reconnect guidance ("needs to be reconnected") | That guidance alone |
| 403 whose message is about credits | `Not enough credits. ` + the message |
| 429 naming a per-day or per-hour limit | `Limit reached. ` + the message |
| Anything else | Unchanged: `Invalid request (400). (Server: …)`, `Access denied. …`, `Local Falcon API error: 5xx …` |

`GBP_PERMISSION_DENIED`, `GBP_INVALID_REQUEST`, `GBP_REQUEST_FAILED`, and `GBP_REAUTH_REQUIRED`
with Google's own text, keep the unchanged wording: their messages are Google's raw text or
one-line validation messages, not guidance.

Other named cases:
- **A reply that is not JSON** (`unreadableReplyError`): 500 and above says "Local Falcon had a
  temporary problem (HTTP n)"; 400 to 499 says the reply "could not be read (HTTP n)"; below 400
  no HTTP error is claimed.
- **`getLocalFalconGuardReport` 404**: says the location is not monitored by Falcon Guard and
  names the tools that help, instead of the report-key text.
- **`saveLocalFalconBusinessLocationToAccount`**: failures surface as errors with their own
  message. `error` `MISSING_NAME` / `MISSING_LAT` / `MISSING_LNG` (which LF.api words as a
  permission problem) says what an Apple location needs.
- **Business search** (`withSavedMatchNote`): when `data.true_count` is above `data.count`, the
  reply gains `already_saved_matches` and a note that those matches are already saved. This is a
  normal result, not an error. The 2-credit charge is by design and is not changed.

**ChatGPT profile (`neutralFailure`, `chatgptPolicy.ts`).** The raw reply is classified before the
API client builds its own error. Machine-readable fields are read first, so wording inside a
message cannot route a refusal to the wrong sentence:

1. `code_desc` `GBP_NOT_LINKED`: one of four neutral texts chosen by `gbp_link_status`. Three of
   the statuses end with a link when the reply carries a valid `gbp_connect_url` (see "Connecting
   a Google Account").
2. `code_desc` `GBP_QUOTA_EXCEEDED`: Google is limiting requests; wait about a minute.
3. `error` `MISSING_NAME` / `MISSING_LAT` / `MISSING_LNG`: what an Apple location needs.
4. Otherwise by the text of the reply, in this order: credit shortfall, per-day or per-hour
   limit, entitlement, rate limit, not found, not authorized, could not be confirmed (timeouts),
   generic. LF.api's `parameters` echo of the request is left out of that text, so a search term
   or message containing "plan" or "per hour" cannot choose the sentence.

New ChatGPT text adds no plan, pricing, upgrade or purchase wording.
