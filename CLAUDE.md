# CLAUDE.md — @local-falcon/mcp

The Local Falcon MCP server: a TypeScript (strict, ES modules) Model Context Protocol server that wraps the [Local Falcon API](https://docs.localfalcon.com). Setup and the tool list are in [README.md](README.md).

## Layout

| Path | Purpose |
|---|---|
| `index.ts` | Entry point: transports (STDIO, SSE, HTTP), sessions, Express app |
| `server.ts` | `getServer()`: registers the tools for one session |
| `serverInfo.ts` | Title, description, icon and instructions sent at `initialize` |
| `localfalcon.ts` | API client: one function per endpoint, rate limit, retries, timeouts, error messages |
| `chatgptPolicy.ts` | Which tools and wording ChatGPT sessions get |
| `requestSource.ts` | Identifies the calling client for `request_source` |
| `gbpConfirmation.ts` | User approval before destructive Google Business Profile writes |
| `gbpResults.ts`, `googleConnect.ts`, `starterCampaign.ts`, `accountSetup.ts`, `aiVisibilityNudge.ts` | Extra response data on some tools |
| `hubspotInstall.ts` | Finishes installs of the HubSpot app; stores nothing |
| `starterPrompts.ts` | MCP prompts |
| `feedbackScreenshots.ts` | Validates screenshots attached to feedback |
| `eventStore.ts`, `memoryLimit.ts` | Bounded resumability buffer; memory reporting |
| `oauth/` | OAuth 2.1 with PKCE, redirect URI policy, refresh tokens |
| `telemetry/` | Optional usage recorder (HTTP and SSE only) |
| `ui/geogrid-heatmap/` | MCP Apps widget, built to one HTML file |
| `packages/cli/` | The `localfalcon` command-line tool, published as `localfalcon`, and with the same files as `@local-falcon/cli`. It bundles `localfalcon.ts` |
| `plugins/local-falcon/` | Claude plugin, and the only copy of the skills |
| `chatgpt/`, `scripts/` | ChatGPT package manifest; build and version scripts |

## Commands

```bash
npm install
npx tsc --noEmit         # type check
npm run build            # dist/, including the widget
npm test                 # needs Bun, and the widget built first
npm run start            # STDIO
npm run start:HTTPAndSSE # hosted transports
npm run build:chatgpt    # ChatGPT package ZIP
```

Copy `.env.example` to `.env.local`; it documents every setting. The build scripts set `NODE_OPTIONS` inline, so on Windows run them from a Unix-like shell. The widget reads `GOOGLE_MAPS_API_KEY` at build time.

## Approved text

Do not change these without approval from the maintainers. AI apps read them, app directories review them, and tests pin much of them:

- tool names, titles, descriptions, annotations and input schemas
- the server instructions in `serverInfo.ts`
- the starter prompts and the skill files

Put new guidance for the AI in response data instead, as `googleConnect.ts` and `starterCampaign.ts` do.

## Adding or changing a tool

- Register it in `server.ts` with `readOnlyHint`, `destructiveHint` and `openWorldHint` all set. A tool that spends credits or changes existing data is destructive.
- Add its API function to `localfalcon.ts`. Tool parameters are camelCase and the API's are snake_case.
- Send API requests with `fetchWithTimeout()`. It adds the timeout and `request_source`.
- Google Business Profile endpoints take nested values as bracket fields. `appendFormValue()` builds them, so pass ordinary objects.
- Input schemas are shared across sessions. Never build one from per-session state.
- Decide whether ChatGPT sessions should have the tool, and update the tool counts in the README and the tests.

## Rules that prevent harm

- **Retries.** Calls that spend credits, email the team or add something public are sent once. A retry could charge or publish twice. See `GBP_SEND_ONCE` and the scan, campaign, search and feedback functions.
- **Approval.** Destructive Business Profile writes go through `gbpConfirmation.ts` before anything is sent. A new destructive action needs the same gate. No answer is never approval.
- **Errors.** A refused or failed call returns an error, never a normal result. `isRetryableError`, and `isPermissionError` in the widget, match on error wording, so keep the tests that pin it.
- **Sign-in.** A temporary API problem answers 503, never `invalid_grant`, which signs the user out. Redirect URIs are checked at `/register`, `/oauth/authorize` and `/oauth/callback`, and the three must agree.
- **ChatGPT.** Sessions may use existing credits but must never lead to a purchase or a separate charge. `chatgptPolicy.ts` holds the excluded tools, the restricted articles and the neutral wording.
- **Secrets.** Never log or store API keys, tokens or account connection links. `telemetry/fingerprint.ts` redacts what the recorder keeps.
- **Tests** replace the HTTP layer. No test may reach the real API.

## Easy to break

- **STDIO:** stdout carries the protocol. Log to stderr.
- **OAuth scopes:** both discovery documents and the token response must say `api offline_access`, or ChatGPT asks the user to sign in again and again.
- **Approval dialog:** send it with `server.server.elicitInput()`, not `ctx.sendRequest()`, which is never delivered over HTTP here.
- **Widget results:** Claude and ChatGPT deliver tool results in different shapes, and ChatGPT rejects `_meta: null`. Keep the parsing order and `patchNullMeta()` in `ui/geogrid-heatmap/main.ts`.
- **Widget address:** hosts cache the widget by its `ui://` address in `server.ts`. Its `_meta.ui.domain` is required.
- **Several report keys:** the five single-report tools share `severalReports()` in `server.ts`. Without a fieldmask it asks for key figures only. It refuses `data_points`, removes grid points from the reply, and moves reports past the size limit to `not_processed`, because 50 full reports would be several megabytes.
- **Session recovery:** `index.ts` sets private fields of the MCP SDK's transport. After an SDK upgrade, run `chatgptProfile.test.ts`.
- **ChatGPT package:** the server address in `chatgpt/mcp.json` must not change. Text between the `outside-chatgpt` markers in a `SKILL.md` is left out of the package.
- **Sessions:** each one keeps its own `McpServer`, so anything stored per session needs a limit.

## Releasing

Merging to `main` deploys the hosted server. A release is separate: it publishes the npm package and the desktop bundle.

1. Set the same version in `package.json`, `package-lock.json`, `manifest.json` and `plugins/local-falcon/.claude-plugin/plugin.json`.
2. Run `node scripts/check-versions.mjs`.
3. Merge to `main`, then create a GitHub release on that commit, tagged `v<version>`.

A published npm version cannot be replaced. If a release fails part-way, fix it in the next version and leave the tag alone. Do not rename `.github/workflows/npm-publish.yml` or its `publish` job: npm publishing is tied to them. The ChatGPT package has its own version in `chatgpt/plugin.json`.

The command-line tool is released on its own: set the version in `packages/cli/package.json`, merge to `main`, then push the tag `cli-v<version>` on that commit. Do not make a GitHub release for that tag: releases are for the server.

## This repository is public

Code comments, docs, commit messages and pull requests say what the code does and why. Leave out names, internal systems, usage numbers, customer details and accounts of past problems. Report security issues as described in [SECURITY.md](SECURITY.md).
