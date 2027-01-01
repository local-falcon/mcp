# Local Falcon MCP Server

<p align="center">
  <img src="https://www.localfalcon.com/uploads/identity/logos/742656_falcon-ai-logo.svg" alt="Local Falcon" width="120" />
</p>

<p align="center">
  <strong>An MCP (Model Context Protocol) server for the Local Falcon AI visibility and local search intelligence platform</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@local-falcon/mcp"><img src="https://img.shields.io/npm/v/@local-falcon/mcp.svg" alt="npm version"></a>
  <a href="https://github.com/local-falcon/mcp/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg" alt="Node.js"></a>
  <a href="https://www.localfalcon.com"><img src="https://img.shields.io/badge/Local%20Falcon-Website-red" alt="Local Falcon"></a>
  <a href="https://docs.localfalcon.com"><img src="https://img.shields.io/badge/API%20Docs-docs.localfalcon.com-green" alt="API Docs"></a>
</p>

[Local Falcon](https://www.localfalcon.com/) tracks how visible a business is across AI search platforms, Google Maps, and Apple Maps. This server gives MCP clients access to its scans, tracking and reports, and to connected Google Business Profiles.

> **Working in a terminal?** `npx localfalcon --help` runs the [`localfalcon` command-line tool](packages/cli/README.md). It covers scans, campaigns, reports and Business Profiles for people, scripts and coding agents that can run shell commands. In a chat app or any other MCP client, connect to this server as described below. Both use the same Local Falcon account and credits.

---

## Features

- **MCP tools** for scanning, reporting, campaign management, competitor analysis, reviews, Falcon Guard monitoring, and Google Business Profile management
- **Interactive MCP Apps widget** — geo-grid heatmap with Google Maps, colored rank pins, and clickable detail panels
- **OAuth 2.1** with PKCE, refresh token support, and dynamic client registration
- **Explicit tool annotations** — `readOnlyHint`, `destructiveHint`, and `openWorldHint` describe each tool's effects and scope
- **Multi-platform** — Google Maps, Apple Maps, ChatGPT, Gemini, Google AI Overviews, AI Mode
- **Works in ChatGPT, Claude and other MCP clients** over OAuth, with no API key to manage

---

## Connect

Most people should use the hosted server at `https://mcp.localfalcon.com`. There is nothing to install: you need a Local Falcon account and an MCP client. [Node.js](https://nodejs.org/) 20 or newer is needed only for `mcp-remote` or to run the server on your own computer.

### OAuth (Recommended)

You sign in to Local Falcon and approve access. There is no API key to manage.

1. Set the URL to `https://mcp.localfalcon.com`
2. Set **Authentication** to **OAuth**
3. Leave **Client ID** and **Client Secret** empty — the server handles client registration automatically
4. Connect and authorize when redirected to Local Falcon

### Bearer Token

If your MCP client does not support OAuth, you can use your Local Falcon API key as a Bearer token.

1. Set the URL to `https://mcp.localfalcon.com`
2. Set **Authentication** to **Bearer Token**
3. Enter your Local Falcon API key as the token value

The API key is not accepted in the URL. A request that carries it only as a query parameter is refused.

### Agent Foundation (a13n)

Local Falcon is listed as a built-in remote MCP preset in [Agent Foundation (a13n)](https://a13n.dev/integrations/#local-falcon). To add it via Harness UI YAML configuration:

```yaml
schema_version: "2"
kind: mcp_server
id: mcp-local-falcon
name: Local Falcon
transport:
  url: https://mcp.localfalcon.com
  oauth:
    registration: dcr
```

---

## Running via Remote (HTTP)

For MCP clients that use `mcp-remote` (all platforms). With no extra arguments, `mcp-remote` opens your browser and signs you in with OAuth:

```json
{
  "mcpServers": {
    "local-falcon-mcp": {
      "command": "npx",
      "args": ["mcp-remote", "https://mcp.localfalcon.com"]
    }
  }
}
```

To use your API key instead, send it as a Bearer token:

```json
{
  "mcpServers": {
    "local-falcon-mcp": {
      "command": "npx",
      "args": [
        "mcp-remote",
        "https://mcp.localfalcon.com",
        "--header",
        "Authorization:${AUTH_HEADER}"
      ],
      "env": {
        "AUTH_HEADER": "Bearer INSERT_YOUR_API_KEY_HERE"
      }
    }
  }
}
```

## Running via Remote (SSE — Legacy)

The `/sse` endpoint is for older clients that do not support Streamable HTTP. Use the same configuration as above with the URL `https://mcp.localfalcon.com/sse`. New setups should use `https://mcp.localfalcon.com`.

## Running via STDIO

**Claude Desktop:** download the latest `.mcpb` bundle from [Releases](https://github.com/local-falcon/mcp/releases) and open it.

**Other clients:** install the package in a folder of your choice, then point your client at it. This needs Node.js 20 or newer and your Local Falcon API key.

```bash
mkdir lf-mcp
cd lf-mcp
npm i @local-falcon/mcp
```

macOS and Linux (use the full path to your folder):

```json
{
  "mcpServers": {
    "local-falcon-mcp": {
      "command": "node",
      "args": ["/Users/YOUR_USERNAME/lf-mcp/node_modules/@local-falcon/mcp/dist/index.js"],
      "env": {
        "LOCAL_FALCON_API_KEY": "INSERT_YOUR_API_KEY_HERE"
      }
    }
  }
}
```

Windows:

```json
{
  "mcpServers": {
    "local-falcon-mcp": {
      "command": "node",
      "args": ["C:\\Users\\YOUR_USERNAME\\lf-mcp\\node_modules\\@local-falcon\\mcp\\dist\\index.js"],
      "env": {
        "LOCAL_FALCON_API_KEY": "INSERT_YOUR_API_KEY_HERE"
      }
    }
  }
}
```

---

## MCP Apps

The server includes an interactive [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) widget that renders inside supported AI clients (Claude, ChatGPT).

### Geo-Grid Heatmap

When you call `getLocalFalconReport`, clients that support MCP Apps will display an interactive geo-grid heatmap widget featuring:

- **Metrics bar** — keyword, business name, grid size, ARP, ATRP, SoLV, scan date
- **Google Maps** — full interactive map with colored rank pins (green = rank 1, red = rank 9+)
- **Detail panel** — click any pin to see the full business listing at that grid point with ratings, reviews, categories, and AI scrape content
- **HTML sanitizer** — AI scrape content is sanitized with an allowlist of safe tags, attributes, and image domains before rendering

The widget is built as a single-file HTML application using Vite and served as an MCP App resource.

---

## Tool availability by client

The same `https://mcp.localfalcon.com` endpoint offers **63 tools**. Sessions from ChatGPT get **60**: the three On-Demand tools (`getLocalFalconGoogleBusinessLocations`, `getLocalFalconRankingAtCoordinate` and `getLocalFalconKeywordAtCoordinate`) are not offered there. Everything else works the same way in every client, with your existing Local Falcon plan and credits.

## Tools

All tools explicitly declare the three MCP annotation hints. Hints describe behavior; they are not a substitute for authorization or confirmation of consequential actions.

| Annotation | Meaning in this server |
|---|---|
| `readOnlyHint: true` | Retrieves data without changing state or consuming credits/billable usage. |
| `destructiveHint: true` | Spends credits, enables future credit use, or overwrites/removes existing state. Reversibility alone does not make an update non-destructive. |
| `openWorldHint: false` | Interacts with bounded account data, connected GBP reads, the fixed Local Falcon KB, or local grid arithmetic. Data's historical origin does not determine this hint. |
| `openWorldHint: true` | Searches open public systems, schedules/runs public scans, or publishes/edits a public GBP. |

### Scan Reports
* **listLocalFalconScanReports**: Lists all existing scan reports. Check here first before running new scans to avoid duplicates.
* **getLocalFalconReport**: Retrieves a specific scan report by report key (e.g., `https://www.localfalcon.com/reports/view/XXXXX`). Renders an interactive geo-grid heatmap in MCP Apps-capable clients. Pass up to 50 report keys separated by commas to get key figures for several reports in one call (no heatmap for several).
* **runLocalFalconScan**: Runs a new scan at the specified coordinates to get ranking data for a business.

### Campaign Management
* **listLocalFalconCampaignReports**: Lists all campaign reports. Campaigns track rankings at scale with scheduled scans.
* **getLocalFalconCampaignReport**: Retrieves a specific campaign report (e.g., `https://www.localfalcon.com/campaigns/view/XXXXX`).
* **createLocalFalconCampaign**: Creates a new campaign with scheduled recurring scans. Optionally sets the platforms, the keyword type (maps, AI or both) and per-location grids or platforms.
* **updateLocalFalconCampaign**: Edits an existing campaign — settings, locations or keywords.
* **runLocalFalconCampaign**: Manually triggers a campaign to run immediately.
* **pauseLocalFalconCampaign**: Pauses a campaign's scheduled runs.
* **resumeLocalFalconCampaign**: Resumes a paused campaign.
* **reactivateLocalFalconCampaign**: Reactivates a campaign deactivated due to insufficient credits.

### Reviews Analysis
* **listLocalFalconReviewsAnalysisReports**: Lists all Reviews Analysis reports with AI-powered review insights.
* **getLocalFalconReviewsAnalysisReport**: Retrieves a specific Reviews Analysis report.

### Falcon Guard (GBP Monitoring)
* **listLocalFalconGuardReports**: Lists Falcon Guard reports for monitored locations.
* **getLocalFalconGuardReport**: Retrieves a specific Falcon Guard report by place_id.
* **addLocationsToFalconGuard**: Adds locations to Falcon Guard protection.
* **pauseFalconGuardProtection**: Pauses protection for specified locations.
* **resumeFalconGuardProtection**: Resumes protection for paused locations.
* **removeFalconGuardProtection**: Removes locations from Falcon Guard entirely.

### Trend Reports
* **listLocalFalconTrendReports**: Lists auto-generated trend reports showing ranking changes over time.
* **getLocalFalconTrendReport**: Retrieves a specific trend report (e.g., `https://www.localfalcon.com/reports/trend/view/XXXXX`). Pass up to 50 report keys separated by commas to get key figures for several reports in one call.

### Auto Scans
* **listLocalFalconAutoScans**: Lists individually scheduled automatic scans (not campaign-based).

### Location Reports
* **listLocalFalconLocationReports**: Lists auto-generated reports aggregating scans for specific locations.
* **getLocalFalconLocationReport**: Retrieves a specific location report (e.g., `https://www.localfalcon.com/reports/location/view/XXXXX`). Pass up to 50 report keys separated by commas to get key figures for several reports in one call.

### Keyword Reports
* **listLocalFalconKeywordReports**: Lists auto-generated reports aggregating scans for specific keywords.
* **getLocalFalconKeywordReport**: Retrieves a specific keyword report (e.g., `https://www.localfalcon.com/reports/keyword/view/XXXXX`). Pass up to 50 report keys separated by commas to get key figures for several reports in one call.

### Competitor Reports
* **getLocalFalconCompetitorReports**: Lists auto-generated competitor analysis reports.
* **getLocalFalconCompetitorReport**: Retrieves a specific competitor report (e.g., `https://www.localfalcon.com/reports/competitor/view/XXXXX`). Pass up to 50 report keys separated by commas to get key figures for several reports in one call.

### Location Management
* **listAllLocalFalconLocations**: Lists the business locations saved in your account, with their Place IDs. The first place to look for a business; uses no credits.
* **listLocalFalconLocationGroups**: Lists saved location groups in the account.
* **getLocalFalconGoogleBusinessLocations**: Searches Google's public business listings for a business that is not saved in your account yet. It does not list your own locations.
* **searchForLocalFalconBusinessLocation**: Searches Google Maps or Apple Maps for a business that is not saved in your account yet. Costs 2 existing Local Falcon credits per successful search.
* **saveLocalFalconBusinessLocationToAccount**: Saves a business location to your account.

### On-Demand Tools
* **getLocalFalconGrid**: Helper tool that generates grid coordinates for single-point checks.
* **getLocalFalconRankingAtCoordinate**: Single-point ranking check at one coordinate.
* **getLocalFalconKeywordAtCoordinate**: Single-point keyword search at one coordinate.

### Knowledge Base
* **searchLocalFalconKnowledgeBase**: Searches the Local Falcon Knowledge Base for help articles, how-to guides, and platform documentation.
* **getLocalFalconKnowledgeBaseArticle**: Retrieves the full content of a specific Knowledge Base article by ID.

### Account
* **viewLocalFalconAccountInformation**: Retrieves account info including user, credits, and subscription details.

### Feedback
* **submitLocalFalconFeedback**: Sends a bug report, feature request or general feedback to the Local Falcon team. Each account can submit 20 times per hour. You can attach up to 5 screenshots (PNG, JPEG, GIF or WEBP, 8 MB each) in three ways:
  * images uploaded in ChatGPT, which arrive automatically through `openai/fileParams`
  * local file paths, which work only with the STDIO server
  * base64 strings, from any client
* **listLocalFalconFeedback**: Lists the account's submissions and their status: `new`, `triaged`, `in_progress`, `resolved`, `closed` or `wont_fix`.
* **getLocalFalconFeedback**: Retrieves one submission in full. Its screenshot links expire after 15 minutes.

### Manage Google Business Profile

Act on the **live** Google Business Profile behind a location, not on Local Falcon report data. All require the location to be connected to a Google account in your Local Falcon dashboard.

* **getLocalFalconGbpProfile**: Retrieves the live profile — name, address, phone, categories, hours, website, open status.
* **getLocalFalconGbpGoogleUpdates**: Retrieves Google's pending version of the profile, for spotting unapplied Google-suggested edits.
* **getLocalFalconGbpVerificationStatus**: Checks Google verification state. Unverified or suspended profiles rank poorly or not at all.
* **getLocalFalconGbpAttributes**: Lists attributes currently set on the profile.
* **getLocalFalconGbpAvailableAttributes**: Lists attributes Google permits for a category, with expected value types.
* **listLocalFalconGbpServices**: Lists services on the profile, with descriptions and prices.
* **getLocalFalconGbpPerformanceMetrics**: Google's own engagement metrics — impressions, calls, website clicks, direction requests.
* **listLocalFalconGbpPosts**: Lists profile posts (updates, events, offers, alerts).
* **listLocalFalconGbpMedia**: Lists owner-uploaded photos and videos, filterable by category.
* **listLocalFalconGbpCustomerMedia**: Lists customer-uploaded photos and videos.
* **listLocalFalconGbpReviews**: Lists Google reviews and owner replies, up to 50 per page per location, with a token for the next page. Filter by rating or unanswered.
* **listLocalFalconGbpActionLinks**: Lists action links (booking, ordering, appointments).
* **getLocalFalconGbpAvailableActionTypes**: Lists action link types the profile supports.
* **searchLocalFalconGbpCategories**: Searches Google's category taxonomy for `gcid:` identifiers.
* **searchLocalFalconGbpChains**: Searches Google's chain directory.
* **manageLocalFalconGbpPosts**: Creates, updates or deletes a post. Writes live to Google.
* **manageLocalFalconGbpMedia**: Adds, recategorises or deletes owner media. Writes live to Google.
* **manageLocalFalconGbpReviewReplies**: Publishes or deletes public replies to reviews, singly or up to 50 at once.
* **manageLocalFalconGbpActionLinks**: Adds, updates or removes action links.
* **manageLocalFalconGbpServices**: Adds, removes or wholesale-replaces services. `replace` overwrites the entire list.
* **updateLocalFalconGbpProfile**: Updates core details, hours, open status or attributes. Setting `CLOSED_PERMANENTLY` needs the user's approval.

#### Destructive GBP actions require the user's approval

The server asks for approval before it sends any of these to Google:

* deleting a post, media item, review reply or action link
* replacing the whole service list, or setting attributes
* marking a profile `CLOSED_PERMANENTLY`
* clearing or replacing a whole field with `updateLocalFalconGbpProfile` (`clear` or `replace` on details or hours)

How approval works depends on the client:

* **Clients that support MCP elicitation** show the user an approval dialog. The change is made only if the user accepts. An unanswered dialog is never treated as approval.
* **Other clients** get a `confirmation_required` preview of the exact change. The AI shows it to the user and repeats the call only after the user approves, normally with the single-use `confirmationToken` from the preview. An approval covers only that exact request and expires after 10 minutes.

## Skills

This repo holds one copy of two AI skills, under `plugins/local-falcon/skills/`:

| Skill | Path | Description |
|---|---|---|
| **Local Falcon MCP** (`local-falcon-mcp`) | `plugins/local-falcon/skills/local-falcon-mcp/` | MCP tool usage guidance |
| **Local Visibility** (`local-falcon`) | `plugins/local-falcon/skills/local-falcon/` | General AI visibility & local SEO strategy — platform analysis, metrics interpretation, prompt templates |

## Claude plugin

`plugins/local-falcon/` is a Claude plugin: the two skills above, plus the address of the hosted server (`https://mcp.localfalcon.com`), which you sign in to with your Local Falcon account. It has no hooks, no scripts and no local server. See [`plugins/local-falcon/README.md`](plugins/local-falcon/README.md).

---

## For Developers

> **Note:** End users only need [Node.js](https://nodejs.org/) 20 or newer (LTS) and npm to install and run this server. The instructions below are for contributors and developers working on the source code.

### Prerequisites

- [Node.js](https://nodejs.org/) 20+ (LTS recommended)
- npm (included with Node.js)
- [Bun](https://bun.sh/), for `npm run start*`, `npm run inspector` and `npm test`: these scripts call `bun`

### Build

```bash
npm install
npm run build
```

The build compiles TypeScript to `dist/` and builds the MCP Apps UI widget to `dist/ui/`.

### Run MCP Inspector

```bash
npm run inspector
```

### Run MCP Server

```bash
npm run start             # STDIO mode (default)
npm run start:sse         # SSE mode with OAuth
npm run start:http        # HTTP mode with OAuth
npm run start:HTTPAndSSE  # Both SSE and HTTP
```

---

## License

MIT

## Acknowledgments

- [Local Falcon API Documentation](https://docs.localfalcon.com)
- [Model Context Protocol (MCP)](https://github.com/modelcontextprotocol)
- [@modelcontextprotocol/sdk](https://www.npmjs.com/package/@modelcontextprotocol/sdk) (Anthropic MCP SDK)
- [@modelcontextprotocol/ext-apps](https://www.npmjs.com/package/@modelcontextprotocol/ext-apps) (MCP Apps SDK)
