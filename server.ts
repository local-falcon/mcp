import { getRequestSource } from "./requestSource.js";
import { reportFetchFieldmask, splitReportResult, REPORT_WIDGET_META_KEY, REPORT_KEYS_PATTERN, REPORT_SUMMARY_FIELDMASK, TREND_SUMMARY_FIELDMASK, COMPETITOR_SUMMARY_FIELDMASK, KEYWORD_SUMMARY_FIELDMASK, LOCATION_SUMMARY_FIELDMASK, parseReportKeys, asksForDataPoints, severalReportsResult } from "./reportPayload.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { getMcpProfile, CHATGPT_EXCLUDED_TOOLS, withProfilePolicy, withResourceProfilePolicy, filterKnowledgeBaseSearch, isBlockedArticle, normalizeArticleId, KB_UNAVAILABLE, textError, sanitizeAccountResponse } from "./chatgptPolicy.js";
import { createGbpConfirmationGate, profileFieldWipe, repeatConfirmsFor } from "./gbpConfirmation.js";
import { replyOutcomeResult, withReviewPaging } from "./gbpResults.js";
import { SERVER_DESCRIPTION, SERVER_ICONS, SERVER_INSTRUCTIONS, SERVER_TITLE, SERVER_WEBSITE_URL } from "./serverInfo.js";
import { McpServer, ResourceTemplate, type ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { fetchLocalFalconAutoScans, fetchLocalFalconFullGridSearch, fetchLocalFalconGoogleBusinessLocations, fetchLocalFalconGrid, fetchLocalFalconKeywordAtCoordinate, fetchLocalFalconKeywordReport, fetchLocalFalconKeywordReports, fetchLocalFalconLocationReport, fetchLocalFalconLocationReports, fetchAllLocalFalconLocations, fetchLocalFalconLocationGroups, fetchLocalFalconRankingAtCoordinate, fetchLocalFalconReport, fetchLocalFalconReportsByKeys, fetchLocalFalconReports, fetchLocalFalconTrendReport, fetchLocalFalconTrendReports, fetchLocalFalconCompetitorReports, fetchLocalFalconCompetitorReport, fetchLocalFalconCampaignReports, fetchLocalFalconCampaignReport, fetchLocalFalconGuardReports, fetchLocalFalconGuardReport, runLocalFalconScan, searchForLocalFalconBusinessLocation, searchCostClause, withSavedMatchNote, isOnDemandRefusal, fetchLocalFalconAccountInfo, saveLocalFalconBusinessLocationToAccount, addLocationsToFalconGuard, pauseFalconGuardProtection, resumeFalconGuardProtection, removeFalconGuardProtection, createLocalFalconCampaign, updateLocalFalconCampaign, runLocalFalconCampaign, pauseLocalFalconCampaign, resumeLocalFalconCampaign, reactivateLocalFalconCampaign, fetchLocalFalconReviewsAnalysisReports, fetchLocalFalconReviewsAnalysisReport, searchLocalFalconKnowledgeBase, getLocalFalconKnowledgeBaseArticle,
  getGbpLocation, getGbpGoogleUpdated, getGbpVerification, getGbpAttributes, listGbpServices,
  getGbpMetrics, listGbpPosts, listGbpMedia, listGbpCustomerMedia, listGbpReviews, listGbpLinks,
  listGbpCategories, listGbpChains, listGbpAttributeMetadata, listGbpActionTypes,
  createGbpPost, updateGbpPost, deleteGbpPost,
  createGbpMedia, updateGbpMedia, deleteGbpMedia,
  replyToGbpReviews, deleteGbpReviewReply,
  createGbpLink, updateGbpLink, deleteGbpLink,
  addGbpServices, removeGbpServices, replaceGbpServices,
  updateGbpLocation, updateGbpHours, updateGbpStatus, updateGbpAttributes,
  submitLocalFalconFeedback, listLocalFalconFeedback, getLocalFalconFeedback } from "./localfalcon.js";
import { resolveFeedbackScreenshots, MAX_SCREENSHOTS } from "./feedbackScreenshots.js";
import { starterSuggestionFor } from "./starterCampaign.js";
import { GOOGLE_CONNECT_ARTICLE_IDS, googleConnectBlock, googleConnectBlockFrom, googleConnections, mentionsGoogleConnect, withGoogleConnect } from "./googleConnect.js";
import { setupForAccount, setupForEmptyList, withAccountSetup } from "./accountSetup.js";
import { withAiVisibilityNudge } from "./aiVisibilityNudge.js";
import { registerStarterPrompts } from "./starterPrompts.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { registerAppResource, registerAppTool } from "@modelcontextprotocol/ext-apps/server";
// MCP Analytics recorder (no-op unless MCPA_DATABASE_URL is set). See telemetry/.
import { recorder, catalogTools, isCatalogued, toolsListShaFor } from "./telemetry/recorder.js";
import { withRecording, recordGbpGate } from "./telemetry/wrap.js";
import type { ToolCatalogEntry } from "./telemetry/schema.js";

dotenv.config({ path: ".env.local" });


const DEFAULT_LIMIT = "10"

// The most array items and object keys one tools/call may carry in its arguments.
// The SDK counts every array item and every object key, at any depth, across the
// whole arguments object (strings and numbers add nothing), and refuses a call
// over the limit before the arguments reach the tool's schema or its handler.
//
// Without it, a request that fits the 100 KB body limit can still carry about
// 34,000 elements: validating them, and building a schema error for each bad one,
// costs memory out of proportion to the request (GHSA-46jr-4wx8-v453,
// GHSA-mrhx-c7xc-m3w5).
//
// The largest calls a real account makes are far smaller: a 500-location campaign
// with every location overridden is about 3,000 elements (six per location), 300
// Business Profile services with a description and a price about 2,400, and 150
// attributes about 2,000. A campaign that fits the body limit cannot pass about
// 4,500.
export const MAX_TOOL_INPUT_ELEMENTS = 5000;

// Platforms a campaign can scan. 'native' is each location's own map platform
// (Google, or Apple for Apple listings). The campaign runner silently drops any
// other value, so they are rejected here instead.
const CAMPAIGN_PLATFORMS = ['native', 'google', 'apple', 'gaio', 'chatgpt', 'gemini', 'aimode'];

function normalizeCampaignPlatforms(value: string): { platforms: string; invalid: string[] } {
  const list = [...new Set(value.split(',').map(p => p.trim().toLowerCase()).filter(Boolean))];
  return { platforms: list.join(','), invalid: list.filter(p => !CAMPAIGN_PLATFORMS.includes(p)) };
}

const CAMPAIGN_FREQUENCIES = ['one-time', 'daily', 'weekly', 'biweekly', 'monthly', 'every-2-weeks', 'every-3-weeks', 'every-4-weeks'] as const;
const CAMPAIGN_GRID_SIZES = ['3', '5', '7', '9', '11', '13', '15', '17', '19', '21'] as const;

type CampaignLocationSetting = {
  placeId: string;
  gridSize?: string | null;
  radius?: number | null;
  measurement?: 'mi' | 'km' | null;
  platforms?: string | null;
};

// The API's campaign create reads location_settings as JSON keyed by Place ID, with exactly
// these snake_case keys, and rejects any other key. Validated here so a bad entry never
// leaves a half-built campaign behind.
function buildCampaignLocationSettings(
  placeIds: string,
  settings: CampaignLocationSetting[],
): { settings?: Record<string, Record<string, string>>; error?: string } {
  const campaignPlaces = new Set(placeIds.split(',').map(p => p.trim()).filter(Boolean));
  const out: Record<string, Record<string, string>> = {};
  for (const setting of settings) {
    const placeId = setting.placeId.trim();
    if (!campaignPlaces.has(placeId)) {
      return { error: `locationSettings includes ${placeId}, which is not in placeId.` };
    }
    if (out[placeId]) {
      return { error: `locationSettings lists ${placeId} more than once.` };
    }
    const entry: Record<string, string> = {};
    if (setting.gridSize) entry.grid_size = setting.gridSize;
    if (setting.radius != null) entry.radius = setting.radius.toString();
    if (setting.measurement) entry.measurement = setting.measurement;
    if (setting.platforms) {
      const platformList = normalizeCampaignPlatforms(setting.platforms);
      if (platformList.invalid.length) {
        return { error: `Unsupported platform(s) for ${placeId}: ${platformList.invalid.join(', ')}. Use: ${CAMPAIGN_PLATFORMS.join(', ')}.` };
      }
      if (platformList.platforms) entry.platforms = platformList.platforms;
    }
    if (!Object.keys(entry).length) {
      return { error: `locationSettings for ${placeId} sets nothing. Give at least one of gridSize, radius, measurement or platforms.` };
    }
    out[placeId] = entry;
  }
  return { settings: out };
}

// Filled per location when the campaign runs.
const KEYWORD_PLACEHOLDERS = "Keywords may contain placeholders filled per location at run time: {category} (the location's first category), {city}, {locality}, {state}, {state_code}, {zip}, {country} (country code, e.g. US). A placeholder with no saved value becomes empty, and a location with no category keeps the literal {category}. Example: '{category} {city}'. Keywords are comma-separated, so never put a comma inside a keyword.";

// Campaign runs are listed as YYYY-MM-DD; accept MM/DD/YYYY from older callers.
function normalizeCampaignRun(run: string): string {
  const us = run.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return us ? `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}` : run;
}

function handleNullOrUndefined(value: string | null | undefined): string {
  if (value === null || value === undefined) {
    return "";
  }
  return value;
}

// Read version from package.json. Tries both source layout (server.ts at
// repo root) and compiled layout (dist/server.js, package.json one level up).
function readPackageVersion(): string {
  for (const candidate of ["./package.json", "../package.json"]) {
    try {
      const url = new URL(candidate, import.meta.url);
      const pkg = JSON.parse(fs.readFileSync(url, "utf8"));
      if (pkg.version) return pkg.version;
    } catch {}
  }
  return "0.0.0";
}

export const VERSION = readPackageVersion();


export interface ServerOptions {
  /**
   * The server can read the caller's local disk. True only for STDIO, where
   * server and client share a machine; it exposes screenshotPaths on
   * submitLocalFalconFeedback. Remote sessions never see that field.
   */
  localFiles?: boolean;
}

// Zod 3 binds its methods onto every schema instance, so building each tool's
// input schema per session dominated a session's retained heap. Schemas are
// immutable and depend only on the profile and localFiles, so the first instance
// built for each key is reused by every later session.
// Do NOT build a tool schema from per-session or per-request state: it would be
// silently shared with every other session on the same key.
const sharedSchemas = new Map<string, unknown>();
function sharedSchema<T>(key: string, schema: T): T {
  const hit = sharedSchemas.get(key);
  if (hit !== undefined) return hit as T;
  sharedSchemas.set(key, schema);
  return schema;
}

// Approved wording, shared by the trend, competitor, keyword and location report tools.
const SEVERAL_REPORT_KEYS = "Several reports in one call: pass up to 50 report keys separated by commas in reportKey instead of calling this tool once per report. The result is then {count, requested, reports[], processing[], unavailable[], not_processed[]}: one entry per report in reports, keys that could not be read in unavailable, and keys left over when the time limit for one call was reached in not_processed (call again with those). The fieldmask applies to each report and report_key is always included. Without a fieldmask, several reports return key figures only. data_points is for one report at a time.";
const SEVERAL_REPORT_KEYS_FIELD = " For several reports in one call, up to 50 report keys separated by commas.";
const REPORT_KEYS_MESSAGE = "reportKey must be 15 lowercase hex characters (a-f, 0-9), or up to 50 such keys separated by commas";

/** Several report keys: one backend request, key figures unless a fieldmask says otherwise. */
async function severalReports(apiKey: string, reportKeys: string[], fieldmask: string | undefined, path: Parameters<typeof fetchLocalFalconReportsByKeys>[3], defaultFields: string, toolName: string) {
  if (asksForDataPoints(fieldmask)) {
    return { isError: true as const, content: [{ type: "text" as const, text: `data_points can only be requested for one report at a time. Remove data_points from the fieldmask, or call ${toolName} with a single report key.` }] };
  }
  const usedDefaultFields = !fieldmask || fieldmask === "*" || fieldmask === "0";
  const reply = await fetchLocalFalconReportsByKeys(apiKey, reportKeys, usedDefaultFields ? defaultFields : fieldmask!, path);
  return { content: [{ type: "text" as const, text: JSON.stringify(severalReportsResult(reply, usedDefaultFields, toolName), null, 2) }] };
}

export const getServer = (sessionMapping: Map<string, { apiKey: string }>, requestSource = getRequestSource(), options: ServerOptions = {}) => {
  const profile = getMcpProfile(requestSource);
  // Recording only: the tool catalog (tools table, tool-list fingerprint) is
  // collected once per profile per process, not per session.
  const catalog: ToolCatalogEntry[] | undefined = recorder.active && !isCatalogued(profile) ? [] : undefined;
  const getApiKey = (ctx: any) => {
    const sessionId = ctx?.sessionId;
    const sessionHeaders = sessionMapping.get(sessionId)
    if (!sessionHeaders) {
      return process.env.LOCAL_FALCON_API_KEY;
    }
    return sessionHeaders.apiKey;
  };

  // Server details and instructions are the same for every client and both
  // profiles (serverInfo.ts). The details stay small on purpose: a client that
  // limits their size drops all of them, icon and title included, when the
  // limit is passed. Guidance for the AI goes in `instructions`, not `description`.
  const server = new McpServer(
    {
      name: "Local Falcon MCP Server",
      title: SERVER_TITLE,
      version: VERSION,
      websiteUrl: SERVER_WEBSITE_URL,
      description: SERVER_DESCRIPTION,
      icons: SERVER_ICONS,
    },
    {
      capabilities: { extensions: { "io.modelcontextprotocol/ui": {} } } as any,
      maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS,
      instructions: SERVER_INSTRUCTIONS,
    }
  );

  // Log what each client negotiated. Elicitation support decides which approval
  // path gbpConfirmation.ts takes, and some connector routes advertise it
  // without being able to deliver the dialog — this is the line to compare when
  // a destructive GBP call behaves differently across two clients. stderr only:
  // in STDIO mode stdout is the protocol channel.
  server.server.oninitialized = () => {
    const client = server.server.getClientVersion();
    const capabilities = server.server.getClientCapabilities();
    console.error(`[session] initialized by ${client?.name ?? "unknown client"}${client?.version ? " " + client.version : ""} (request_source=${requestSource}); elicitation=${JSON.stringify(capabilities?.elicitation ?? null)}`);
    const sessionId = server.server.transport?.sessionId;
    if (recorder.active && sessionId) recorder.sessionInitialized(sessionId, client, profile, toolsListShaFor(profile), requestSource);
  };

  // ── MCP Apps: Geo-Grid Heatmap ─────────────────────────────────────────────
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);

  // The built single-file widget always lives at <packageRoot>/dist/ui/..., but
  // __dirname depends on how the server was started: it is the package root when
  // running from source (bun/ts-node) and dist/ when running the compiled build.
  // The previous single hardcoded "dist/ui/..." only worked from source — from
  // dist/ it resolved to dist/dist/ui/... and the resource read failed with
  // ENOENT, which broke the widget for every compiled deployment (npm install,
  // the MCPB bundle, and the Docker image).
  //
  // Both candidates point at a dist/ui location on purpose: never fall back to
  // ui/geogrid-heatmap/index.html, which is the unbuilt Vite template and would
  // silently serve a broken widget referencing ./main.ts.
  const GEOGRID_HTML_CANDIDATES = [
    "dist/ui/geogrid-heatmap/index.html",
    "../dist/ui/geogrid-heatmap/index.html",
  ];

  const resolveGeogridHtml = (): string => {
    for (const candidate of GEOGRID_HTML_CANDIDATES) {
      const resolved = path.resolve(__dirname, candidate);
      if (fs.existsSync(resolved)) return resolved;
    }
    throw new Error(
      `Geo-grid widget HTML not found (looked for ${GEOGRID_HTML_CANDIDATES.join(", ")} ` +
        `relative to ${__dirname}). Run "npm run build:ui".`
    );
  };

  // Profile is selected from authenticated request attribution and fixed for this server/session.
  // Excluded tools are never registered, so raw tools/call cannot bypass discovery.
  function registerTool<S extends z.ZodRawShape>(
    name: string, description: string, schema: S,
    annotations: ToolAnnotations, handler: ToolCallback<S>,
    meta?: Record<string, unknown>,
  ) {
    if (profile === "chatgpt" && CHATGPT_EXCLUDED_TOOLS.has(name)) return;
    schema = sharedSchema(`${profile}|${options.localFiles === true}|${name}`, schema);
    catalog?.push(catalogEntry(name, description, schema, annotations, meta));
    // Every tool is recorded here, in one place, so a new tool is recorded from its first call.
    const recorded = withRecording(name, annotations, profile, withProfilePolicy(profile, handler));
    if (meta) {
      // server.tool() has no _meta slot; registerTool() is the same registration with one.
      return server.registerTool(name, { description, inputSchema: schema, annotations, _meta: meta }, recorded as any);
    }
    return server.tool(name, description, schema, annotations, recorded);
  }

  function registerProfileAppTool<S extends z.ZodRawShape>(
    name: string,
    config: { description: string; title: string; inputSchema: S; annotations: ToolAnnotations; _meta: Record<string, unknown> },
    handler: ToolCallback<S>,
  ) {
    config = { ...config, inputSchema: sharedSchema(`${profile}|${options.localFiles === true}|${name}`, config.inputSchema) };
    catalog?.push(catalogEntry(name, config.description, config.inputSchema, { ...config.annotations, title: config.title }, config._meta));
    return registerAppTool(server, name, config, withRecording(name, config.annotations, profile, withProfilePolicy(profile, handler)));
  }

  // Human approval for the eight destructive GBP operations. One gate per
  // server, i.e. per session; its tokens outlive the session (gbpConfirmation.ts).
  // A client that cannot send the token confirms by repeating the call instead.
  const gbpGate = recordGbpGate(
    createGbpConfirmationGate(server, { repeatConfirms: repeatConfirmsFor(requestSource) }),
    () => server.server.transport?.sessionId,
  );

  // Version the changed HTML to refresh host caches; retain the previous URI.
  const registerGeogridResource = (uiUri: string) => registerAppResource(server, "Geo-Grid Heatmap", uiUri, {}, async () => {
    const html = fs.readFileSync(resolveGeogridHtml(), "utf-8");
    return {
      contents: [{
        uri: uiUri,
        mimeType: "text/html;profile=mcp-app",
        text: html,
        _meta: {
          ui: {
            csp: {
              connectDomains: [
                "https://maps.googleapis.com",
                "https://mapsresources-pa.googleapis.com",
                "https://csi.gstatic.com",
              ],
              resourceDomains: [
                "https://maps.googleapis.com",
                "https://mapsresources-pa.googleapis.com",
                "https://maps.gstatic.com",
                "https://fonts.gstatic.com",
                "https://fonts.googleapis.com",
                "https://csi.gstatic.com",
                "https://lh3.googleusercontent.com",
                "https://lh4.googleusercontent.com",
                "https://lh5.googleusercontent.com",
                "https://lh6.googleusercontent.com",
                "https://images.openai.com",
                "https://fastly.4sqi.net",
              ],
            },
            // Stable origin for widget sandbox — SHA256 hash of MCP server URL
            // Claude format: {hash}.claudemcpcontent.com
            // ChatGPT format (if needed later): mcp-localfalcon-com.oaiusercontent.com
            domain: "82abe0bc24d93c63b15c80a760135490.claudemcpcontent.com",
          },
          "openai/widgetCSP": {
            connect_domains: [
              "https://maps.googleapis.com",
              "https://mapsresources-pa.googleapis.com",
              "https://csi.gstatic.com",
            ],
            resource_domains: [
              "https://maps.googleapis.com",
              "https://mapsresources-pa.googleapis.com",
              "https://maps.gstatic.com",
              "https://fonts.gstatic.com",
              "https://fonts.googleapis.com",
              "https://csi.gstatic.com",
              "https://lh3.googleusercontent.com",
              "https://lh4.googleusercontent.com",
              "https://lh5.googleusercontent.com",
              "https://lh6.googleusercontent.com",
              "https://images.openai.com",
              "https://fastly.4sqi.net",
            ],
          },
        },
      }],
    };
  });
  for (const uiUri of ["ui://reports/geogrid-heatmap/v1.4.17", "ui://reports/geogrid-heatmap/v1.4.16"]) registerGeogridResource(uiUri);

  // Starter prompts for Claude and other normal-profile clients. ChatGPT
  // ignores MCP prompts; its starters are in the plugin package.
  if (profile !== "chatgpt") registerStarterPrompts(server);

  // Data points resource — provides full grid data to the heatmap widget
  server.resource(
    "scan-report-data-points",
    new ResourceTemplate("localfalcon://reports/{report_key}/data_points", { list: undefined }),
    { mimeType: "application/json" },
    withResourceProfilePolicy(profile, async (uri, variables, extra) => {
      const reportKey = variables.report_key;
      const apiKey = getApiKey(extra);
      if (!apiKey) {
        return {
          _meta: {},
          contents: [{
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({ error: "Missing API key" }),
          }],
        };
      }
      const fullReport = await fetchLocalFalconReport(apiKey, reportKey as string, "data_points,places,sources,version,place_id,ai_place_id,report_key,keyword,platform,location,lat,lng,date,grid_size,radius,measurement,arp,atrp,solv,saiv,found_in,total_competitors,competition_solv,max_solv,opportunity_solv");
      // Pending reports are a normal resource state, not incomplete grid data.
      const resourceData = fullReport?._mcp_status === "processing" ? {
        report_key: reportKey,
        _mcp_status: "processing",
        _mcp_note: fullReport._mcp_note,
        ...(fullReport._warnings ? { _warnings: fullReport._warnings } : {}),
      } : fullReport;
      return {
        _meta: {},
        contents: [{
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(resourceData),
        }],
      };
    })
  );

  // Get list of Scan Reports
  registerTool(
    "listLocalFalconScanReports",
    "Lists existing scan reports. ALWAYS check here before running new scans to avoid duplicates and save credits. Returns report metadata including date, keyword, location, ARP, ATRP, SoLV, grid size, and platform. Use filters to narrow results. Campaign scans are listed here too, one report per location, keyword and platform; filter with campaignKey. Campaigns don't generate separate trend, location or keyword reports — their rolled-up data is in the campaign report. Use fieldmask to control returned fields. Recommended fieldmask for browsing: \"report_key,date,keyword,location.name,arp,atrp,solv,grid_size,platform\". Returns 10 results per page by default; set limit (up to 100) for larger pages and pass the returned next_token as nextToken for the next page.",
    {
      limit: z.coerce.number().int().min(1).max(100).optional().describe("Results per page (1-100). Defaults to 10."),
      nextToken: z.string().optional().describe("Pass the next_token from the previous response to get the next page. Keep the same filters and limit as that request."),
      startDate: z.string().optional().describe("A lower limit date of a scan report you wish to retrieve. Expects date formatted as MM/DD/YYYY."),
      endDate: z.string().optional().describe("Upper limit date of a scan report you wish to retrieve. Expects date formatted as MM/DD/YYYY."),
      placeId: z.string().optional().describe("Filter only results for specific Google Place ID. Supports multiple Google Place IDs, seperated by commas."), 
      keyword: z.string().optional().describe("Filter only results similar to specified keyword (loose match)."),
      gridSize: z.enum(['3', '5', '7', '9', '11', '13', '15', '17', '19', '21']).optional().describe("Filter only for specific grid sizes. Expects 3, 5, 7, 9, 11, 13, 15, 17, 19, or 21."), 
      campaignKey: z.string().optional().describe("Filter only results for a specific campaign using the campaign_key."), 
      platform: z.enum(['google', 'apple', 'gaio', 'chatgpt','gemini','grok', 'aimode']).optional().describe("Filter only results for a specific platform."),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "List Scan Reports", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ limit, nextToken, startDate, endDate, placeId, keyword, gridSize, campaignKey, platform, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconReports(apiKey, limit?.toString() ?? DEFAULT_LIMIT, handleNullOrUndefined(nextToken), handleNullOrUndefined(startDate), handleNullOrUndefined(endDate), handleNullOrUndefined(placeId), handleNullOrUndefined(keyword), handleNullOrUndefined(gridSize), handleNullOrUndefined(campaignKey), handleNullOrUndefined(platform), handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  // Get a Specific Scan Report (MCP App-aware — links to geo-grid heatmap widget)
  registerProfileAppTool(
    "getLocalFalconReport",
    {
      description: `Retrieves a specific scan report by report_key. Returns full ranking data, competitor summary, grid visualization images, and AI analysis.

**STRONGLY RECOMMEND** passing a fieldmask on every call. Without one, a single scan report is typically 100-300KB (grid-3 ~112KB, denser markets up to ~300KB), which can overflow LLM context windows. Size hints: \`places\` is the largest single field (~50KB on competitive verticals, 100+ entries each); \`sources\` on AI scans is ~5-15KB (citation list); \`ai_analysis.summary\` alone is ~2KB of HTML-bearing prose and is almost always the right surgical fieldmask for narrative-only analysis. Always strip \`data_points\` (stripped by default) unless per-grid-point data is specifically requested.

**Response shape is platform-specific — pick the recipe that matches your scan's platform:**

- Maps scans (\`platform: google\` or \`apple\`) return top-level \`solv\` plus an \`insights\` object containing:
  - \`insights.solv_competitors.{total, active}\` — total competitors considered vs how many are actually in the grid
  - \`insights.osolv.{yours, top}\` — your SoLV vs the top competitor's SoLV (opportunity-gap signal)
  - \`insights.solv_distance.{yours, average}\` — distance metric around top-3 rankings
  - Per-place metadata includes rating, reviews, phone, url, categories, store_code
- AI scans (\`platform: chatgpt\`, \`gemini\`, \`aimode\`, \`gaio\`, \`grok\`) return top-level \`saiv\` instead of \`solv\`, a \`sources\` array (AI-platform citations), \`ai_place_id\`, and \`bps\` (Buyer Persuasion Score, from -10 to +10; it can be missing when the score is neutral or was not determined). No \`insights\` object on AI. Per-place metadata is leaner (no rating/reviews/phone).
- \`unique_competitors\` is universal on both platform groups.
- \`rankings\` keys mirror the top-level metric: \`by_solv\` on Maps, \`by_saiv\` on AI; \`by_arp\` and \`by_atrp\` on both.

**Recommended fieldmask for Maps analysis:**
\`report_key,date,place_id,platform,keyword,location,lat,lng,grid_size,radius,measurement,arp,atrp,solv,found_in,unique_competitors,insights.solv_competitors.total,insights.solv_competitors.active,ai_analysis.summary,image,heatmap\`

**Recommended fieldmask for AI analysis:**
\`report_key,date,place_id,ai_place_id,platform,keyword,location,arp,atrp,saiv,bps,found_in,unique_competitors,sources,ai_analysis.summary,image,heatmap\`

**About \`ai_analysis\`:** this is a STRUCTURED OBJECT, not an HTML string. Shape: \`{summary, problem: {major[], minor[]}, success: {major[], minor[]}, vulnerable[], competitors, citations[]}\`. The \`summary\` field is a string (HTML-bearing). If you only need the narrative, fieldmask \`ai_analysis.summary\`; if you need the structured breakdown, fieldmask the whole \`ai_analysis\` object.

**Note on list-vs-get asymmetry:** \`listLocalFalconScanReports\` returns the visibility metric polymorphically as \`solv\` regardless of platform (listing convenience). \`getLocalFalconReport\` is platform-explicit — request \`solv\` on Maps or \`saiv\` on AI; the wrong field will simply be absent from the response.

**Several reports in one call:** to compare or summarize scans, pass up to 50 report keys separated by commas in \`reportKey\` instead of calling this tool once per report. The result is then \`{count, requested, reports[], processing[], unavailable[], not_processed[]}\`: one entry per report in \`reports\`, keys of scans still processing in \`processing\`, keys that could not be read in \`unavailable\`, and keys left over when the time limit for one call was reached in \`not_processed\` (call again with those). The fieldmask applies to each report and \`report_key\` is always included. Without a fieldmask, several reports return key figures only: date, platform, keyword, location name, grid settings, ARP, ATRP, SoLV (Maps) or SAIV and BPS (AI), found_in, competitor counts and public_url. \`data_points\` and the interactive grid are for one report at a time. For every scan of a campaign run, getLocalFalconCampaignReport returns these figures in one call.

Requires a report_key from listLocalFalconScanReports. Cannot create new reports — use runLocalFalconScan for that.`,
      inputSchema: {
        reportKey: z.string().min(1).regex(REPORT_KEYS_PATTERN, "reportKey must be 15 lowercase hex characters (a-f, 0-9), or up to 50 such keys separated by commas").describe("The report key of the scan report. 15-character lowercase hex string (e.g., 'ad412d968a25a84'). For several reports in one call, up to 50 report keys separated by commas."),
        fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
      },
      title: "Get Scan Report",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: {
        ui: {
          resourceUri: "ui://reports/geogrid-heatmap/v1.4.17",
          visibility: ["model", "app"],
        },
        "openai/outputTemplate": "ui://reports/geogrid-heatmap/v1.4.17",
        "openai/widgetAccessible": true,
        "openai/widgetDescription": "Interactive geo-grid showing local search rankings across a geographic area with color-coded position indicators",
      },
    },
    async ({ reportKey, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { isError: true, content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      // Several keys: one backend request, key figures unless a fieldmask says
      // otherwise, and no grid for the widget (it draws one report).
      const reportKeys = parseReportKeys(reportKey);
      if (reportKeys.length > 1) {
        return severalReports(apiKey, reportKeys, fieldmask, "reports", REPORT_SUMMARY_FIELDMASK, "getLocalFalconReport");
      }
      // One account-authenticated read supplies both channels. The model keeps
      // its requested fieldmask; the full grid travels only in result metadata.
      const resp = await fetchLocalFalconReport(apiKey, reportKeys[0] ?? reportKey, reportFetchFieldmask(fieldmask), true);
      const { model, widget } = splitReportResult(resp, fieldmask);
      return {
        content: [{ type: "text", text: JSON.stringify(model, null, 2) }],
        _meta: { [REPORT_WIDGET_META_KEY]: widget },
      };
    },
  );

  // Get list of Saved Locations
  registerTool(
    "listAllLocalFalconLocations",
    "Lists the business locations saved in this Local Falcon account, with their Place IDs. Start here whenever you need a business's Place ID or want to know which businesses the account has: it is instant and uses no credits. Filter by name, address, Place ID or store code with query, and use gbpLinked to list only the locations connected to Google Business Profile. Returns 10 locations per page by default; set limit (up to 100) for larger pages and pass the returned next_token as nextToken for the next page.",
    {
      query: z.string().optional().describe("Search query. Matches against location name, address, Place ID, or store code."),
      gbpLinked: z.boolean().optional().describe("Only return locations connected to a Google Business Profile. Use this to find place_ids that work with the Google Business Profile tools."),
      limit: z.coerce.number().int().min(1).max(100).optional().describe("Results per page (1-100). Defaults to 10."),
      nextToken: z.string().optional().describe("Pass the next_token from the previous response to get the next page. Keep the same filters and limit as that request."),
    },
    { title: "List Saved Locations", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ query, gbpLinked, limit, nextToken }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchAllLocalFalconLocations(apiKey, handleNullOrUndefined(query), "", limit?.toString() ?? DEFAULT_LIMIT, handleNullOrUndefined(nextToken), gbpLinked ?? false);
      // An empty first page on an account with no saved locations says where the
      // account stands and what to do next (accountSetup.ts).
      const setup = nextToken ? undefined : await setupForEmptyList(apiKey, resp, Boolean(query || gbpLinked));
      return { content: [{ type: "text", text: JSON.stringify(withAccountSetup(resp, setup), null, 2) }] };
    }
  );

  // Get list of Location Groups
  registerTool(
    "listLocalFalconLocationGroups",
    "Lists all location groups in the Local Falcon account, including the number of locations and the Place IDs contained in each group. Groups may be nested: a group with type 'child' includes a 'parent' object identifying its containing group by key and name, while top-level groups have type 'parent'. Use this to discover how saved locations are organized into groups (e.g. by region or brand) and to pull the Place IDs belonging to a group.",
    {
      query: z.string().optional().describe("Search query. Matches against the group key or name."),
      limit: z.coerce.number().int().min(1).max(1000).optional().describe("Results per page (1-1000). Defaults to 10."),
      nextToken: z.string().optional().describe("Pass the next_token from the previous response to get the next page. Keep the same filters and limit as that request."),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return from each group (e.g., 'name,place_ids'). Available fields: key, name, type, parent, location_count, place_ids, date_created. Omit to return all fields."),
    },
    { title: "List Location Groups", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ query, limit, nextToken, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconLocationGroups(apiKey, limit?.toString() ?? DEFAULT_LIMIT,handleNullOrUndefined(query), handleNullOrUndefined(nextToken), handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  // Search Google for Place ID - OnDemand Endpoint
  registerTool(
    "getLocalFalconGoogleBusinessLocations",
    "Searches Google's public business listings to find the Place ID of a business that is NOT yet saved in this account. It does not list the account's own locations or its connected Google Business Profiles: use listAllLocalFalconLocations for those. Use it only after checking listAllLocalFalconLocations and previous scan reports. Returns several possible matches; confirm the right business before scanning. For accounts without On-Demand API access this automatically uses the standard business search, which costs 2 Local Falcon credits.",
    {
      nextToken: z.string().optional().describe("Pagination token for additional results."),
      query: z.string().describe("The query to search for."),
      near: z.string().optional().describe("Narrow results by location. City, state, country, etc."),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "Find a Business on Google (Not Saved Yet)", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async ({ nextToken, query, near, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      let resp: any;
      try {
        resp = await fetchLocalFalconGoogleBusinessLocations(apiKey, handleNullOrUndefined(nextToken), query, handleNullOrUndefined(near), handleNullOrUndefined(fieldmask));
      } catch (error) {
        // /v1/places is On-Demand only. Accounts without On-Demand (most new users) get
        // a 401 refusal; answer with the standard search every account can use rather
        // than leaving the AI to discover it. Any other failure surfaces as before.
        if (!isOnDemandRefusal(error)) throw error;
        const search = await searchForLocalFalconBusinessLocation(apiKey, query, "google", near ? near : undefined);
        const ignoredToken = nextToken ? " The nextToken was ignored: the standard search returns a single page of results." : "";
        resp = withSavedMatchNote({
          fallback: "standard_location_search",
          note: `This account doesn't have On-Demand API access, so this used the standard business search, which ${searchCostClause(search)}${ignoredToken}`,
          ...search,
        });
      }
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
    // The On-Demand path is metered separately, but the fallback can spend existing credits.
    { spendsCredits: true },
  );

  // Run a Dashboard Scan v2
  registerTool(
    "runLocalFalconScan",
    "Runs a new ranking scan for a business. USES EXISTING CREDITS — make settings and credit use clear before execution. Obtain confirmation only if the user has not already explicitly approved this operation and settings; do not require a redundant second confirmation. Requires: Place ID (business must be saved first), keyword, center coordinates (lat/lng), grid size, radius, measurement unit, and platform. Available platforms: google (Maps), apple (Apple Maps), gaio (Google AI Overviews), chatgpt (ChatGPT), gemini (Gemini), aimode (Google AI Mode). Enable aiAnalysis for AI-generated insights on the results (Google Maps only). Grid size and radius should match the business type and service area. IMPORTANT: Scans take 30 seconds to several minutes to complete depending on grid size and queue load. If the response says 'success: true' with a 'Scan submitted successfully' message, this is EXPECTED — the scan is processing normally. Do NOT treat this as an error or timeout. Immediately follow up with listLocalFalconScanReports (filter by the same placeId) to find the completed report. NEVER retry runLocalFalconScan — the scan is already queued and retrying would consume additional credits. If the report is not found after 4-5 polling attempts, stop polling and tell the user: their scan is still processing and they can check https://www.localfalcon.com/reports for results, or ask again in a few minutes.",
    {
      placeId: z.string().describe("The Google Place ID of the business to match against in results."),
      keyword: z.string().describe("The desired search term or keyword."),
      lat: z.coerce.number().min(-90).max(90).describe("The data point latitude value."),
      lng: z.coerce.number().min(-180).max(180).describe("The data point longitude value."),
      gridSize: z.enum(['3', '5', '7', '9', '11', '13', '15']).describe("The size of the grid."),
      radius: z.coerce.number().min(0.1).max(100).describe("The radius of the grid from center point to outer most north/east/south/west point (0.1 to 100)."),
      measurement: z.enum(['mi', 'km']).describe("The measurement unit of the radius (mi for miles, km for kilometers)."),
      platform: z.enum(['google', 'apple', 'gaio', 'chatgpt', 'gemini', 'aimode']).describe("The current platform to run the new scan against."),
      aiAnalysis: z.boolean().default(false).describe("Whether AI analysis should be generated for this scan (optional, defaults to false)."),
    },
    { title: "Run Ranking Scan", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async ({ placeId, keyword, lat, lng, gridSize, radius, measurement, platform, aiAnalysis }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await runLocalFalconScan(apiKey, placeId, keyword, lat.toString(), lng.toString(), gridSize, radius.toString(), measurement, platform, aiAnalysis);
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
    { spendsCredits: true },
  );

  // Get list of Campaign Reports
  registerTool(
    "listLocalFalconCampaignReports",
    `Lists campaign reports in the account. Campaigns are the primary method for scheduled, recurring scans across multiple locations and/or keywords. Can be configured as: single location + single keyword, multiple locations + single keyword, single location + multiple keywords, or multiple locations + multiple keywords. Campaign scans consolidate all data in the campaign report — no separate location/keyword/trend reports are generated. Use fieldmask to control returned fields. Recommended fieldmask: "report_key,name,status,locations,keywords,frequency,last_run,next_run,arp,atrp,solv,arp_move,atrp_move,solv_move".`,
    {
      startDate: z.string().date().optional().describe("A lower limit date of a Campaign run you wish to retrieve. Expects date formatted as YYYY-MM-DD (ISO 8601)."),
      endDate: z.string().date().optional().describe("Upper limit date of a Campaign run or schedule you wish to retrieve. Expects date formatted as YYYY-MM-DD (ISO 8601)."),
      placeId: z.string().optional().describe("Filter only results for specific Google Place ID. Supports multiple Google Place IDs, seperated by commas."),
      runDate: z.string().date().optional().describe("Filter only results for a specific Campaign run date. Expects date formatted as YYYY-MM-DD (ISO 8601). Defaults to the last report run."),
      limit: z.coerce.number().int().min(1).max(100).optional().describe("Results per page (1-100). Defaults to 10."),
      nextToken: z.string().optional().describe("Pass the next_token from the previous response to get the next page. Keep the same filters and limit as that request."),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "List Campaign Reports", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ startDate, endDate, placeId, runDate, limit, nextToken, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconCampaignReports(apiKey, limit?.toString() ?? DEFAULT_LIMIT, handleNullOrUndefined(startDate), handleNullOrUndefined(endDate), handleNullOrUndefined(placeId), handleNullOrUndefined(runDate), handleNullOrUndefined(nextToken), handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  // Get a Specific Campaign Report
  registerTool(
    "getLocalFalconCampaignReport",
    `Retrieves a specific campaign report with full details: aggregated ARP, ATRP, SoLV metrics, individual scan results, performance breakdowns by keyword and location, and scheduling info. Use the 'run' parameter (YYYY-MM-DD, a date from the report's \`runs\` list) to retrieve a specific historical run — defaults to the latest run. STRONGLY RECOMMEND fieldmask — campaign reports with many locations/keywords can be very large. Recommended fieldmask for overview: "report_key,name,status,locations,keywords,arp,atrp,solv,frequency,last_run,next_run,scans,grid_size,radius,measurement". Note: \`arp_move\`, \`atrp_move\`, \`solv_move\` delta fields appear on list-endpoint items (listLocalFalconCampaignReports) but are not present on this single-get endpoint. Get the report_key from listLocalFalconCampaignReports.`,
    {
      reportKey: z.string().min(1).regex(/^[a-f0-9]{15}$/, "reportKey must be 15 lowercase hex characters (a-f, 0-9)").describe("The report_key of the Campaign Report you wish to retrieve. 15-character lowercase hex string."),
      run: z.string().regex(/^(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4})$/, "run must be a date formatted as YYYY-MM-DD").optional().describe("A run date from the report's `runs` list, formatted as YYYY-MM-DD. Defaults to the latest run."),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "Get Campaign Report", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ reportKey, run, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconCampaignReport(apiKey, reportKey, normalizeCampaignRun(handleNullOrUndefined(run)), handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
  );

  // Create a new Campaign
  registerTool(
    "createLocalFalconCampaign",
    "Creates a new campaign in Local Falcon. Campaigns allow you to schedule recurring scans for one or multiple locations with one or multiple keywords. Locations must already exist in your Saved Locations (use listAllLocalFalconLocations to verify). Set platforms to scan AI platforms as well as maps; each run scans every location × keyword × platform. Use keywordType to run keywords on maps only, AI platforms only, or both, and locationSettings to give individual locations their own grid or platforms. " + KEYWORD_PLACEHOLDERS,
    {
      name: z.string().describe("A name to give the campaign."),
      measurement: z.enum(['mi', 'km']).describe("The measurement unit of your radius (mi for miles, km for kilometers)."),
      gridSize: z.enum(CAMPAIGN_GRID_SIZES).describe("The size of your desired grid."),
      radius: z.coerce.number().min(0.1).max(100).describe("The radius of your grid from center point to outer most point (0.1 to 100)."),
      frequency: z.enum(CAMPAIGN_FREQUENCIES).describe("The specific run frequency for the campaign."),
      placeId: z.string().describe("The location(s) to include in the campaign. Supports multiple Google Place IDs separated by commas."),
      keyword: z.string().describe("The keyword(s) to run against the campaign locations. Supports multiple keywords separated by commas. " + KEYWORD_PLACEHOLDERS),
      startDate: z.string().describe("The date when your campaign runs the first time. Format: MM/DD/YYYY."),
      startTime: z.string().describe("The time of day your campaign should run. Format: friendly time like '9:00 AM'."),
      platforms: z.string().nullish().describe(`Platforms to scan, comma-separated: ${CAMPAIGN_PLATFORMS.join(', ')}. Defaults to native, which is maps only: each location's own map platform (Google Maps, or Apple Maps for Apple listings). Each platform adds one scan per location and keyword on every run, so more platforms use more existing credits.`),
      keywordType: z.enum(['traditional', 'ai', 'both']).nullish().describe("Which platforms the keywords run on: 'traditional' = map platforms only (google, apple), 'ai' = AI platforms only (gaio, aimode, chatgpt, gemini), 'both' = every platform in the campaign. Defaults to both. A keyword only runs where its type overlaps a location's platforms, so 'ai' with the default native platform produces no scans."),
      locationSettings: z.array(z.object({
        placeId: z.string().describe("A Place ID that is also listed in placeId."),
        gridSize: z.enum(CAMPAIGN_GRID_SIZES).nullish().describe("Grid size for this location."),
        radius: z.coerce.number().min(0.1).max(100).nullish().describe("Grid radius for this location (0.1 to 100)."),
        measurement: z.enum(['mi', 'km']).nullish().describe("Measurement unit of this location's radius."),
        platforms: z.string().nullish().describe(`Platforms for this location, comma-separated: ${CAMPAIGN_PLATFORMS.join(', ')}.`),
      })).nullish().describe("Per-location overrides. Each entry names one location from placeId and sets at least one of gridSize, radius, measurement or platforms; anything left out uses the campaign value. Locations without an entry use the campaign settings."),
      aiAnalysis: z.boolean().optional().describe("Whether campaign scans should include AI analysis."),
      notify: z.boolean().optional().describe("Whether email notification should be enabled for the campaign."),
      emailRecipients: z.string().optional().describe("Recipients of email notification. Supports multiple email addresses separated by commas. Required if notify is true."),
      emailSubject: z.string().optional().describe("Email subject of the email notification. Required if notify is true."),
      emailBody: z.string().optional().describe("Email body of the email notification."),
    },
    { title: "Create Campaign", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async ({ name, measurement, gridSize, radius, frequency, placeId, keyword, startDate, startTime, platforms, keywordType, locationSettings, aiAnalysis, notify, emailRecipients, emailSubject, emailBody }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      if (notify && !emailRecipients) {
        return { content: [{ type: "text", text: "emailRecipients is required when notify is enabled." }] };
      }
      if (notify && !emailSubject) {
        return { content: [{ type: "text", text: "emailSubject is required when notify is enabled." }] };
      }
      const platformList = normalizeCampaignPlatforms(handleNullOrUndefined(platforms));
      if (platformList.invalid.length) {
        return { isError: true, content: [{ type: "text", text: `Unsupported platform(s): ${platformList.invalid.join(', ')}. Use: ${CAMPAIGN_PLATFORMS.join(', ')}.` }] };
      }
      const locationList = buildCampaignLocationSettings(placeId, locationSettings ?? []);
      if (locationList.error) {
        return { isError: true, content: [{ type: "text", text: locationList.error }] };
      }
      const resp = await createLocalFalconCampaign(apiKey, {
        name,
        measurement,
        gridSize,
        radius: radius.toString(),
        frequency,
        placeId,
        keyword,
        startDate,
        startTime,
        platforms: platformList.platforms || undefined,
        keywordType: keywordType ?? undefined,
        locationSettings: Object.keys(locationList.settings!).length ? locationList.settings : undefined,
        aiAnalysis: aiAnalysis ?? undefined,
        notify: notify ?? undefined,
        emailRecipients: handleNullOrUndefined(emailRecipients) || undefined,
        emailSubject: handleNullOrUndefined(emailSubject) || undefined,
        emailBody: handleNullOrUndefined(emailBody) || undefined,
      });
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
  );

  // Update an existing Campaign
  registerTool(
    "updateLocalFalconCampaign",
    "Edits an existing campaign in Local Falcon. The required additional fields depend on the action: 'update-settings' modifies campaign-wide settings (name, schedule, frequency, notifications, AI analysis); 'add-location'/'modify-location'/'remove-location' require placeId; 'add-keyword'/'update-keyword'/'remove-keyword' require keyword. Use listLocalFalconCampaignReports to find the campaign_key. NOTE: A campaign cannot be modified while it is currently running — wait until the run finishes before calling this tool. For email-text fields under update-settings, pass the literal string '|empty|' to clear an existing value.",
    {
      campaignKey: z.string().describe("The key of the campaign you wish to edit."),
      action: z.enum([
        'update-settings',
        'add-location',
        'modify-location',
        'remove-location',
        'add-keyword',
        'update-keyword',
        'remove-keyword',
      ]).describe("The edit action to perform on the campaign. Determines which other fields are required: 'update-settings' (no required extras); 'add-location'/'modify-location'/'remove-location' (require placeId); 'add-keyword'/'update-keyword'/'remove-keyword' (require keyword)."),
      placeId: z.string().nullish().describe("Google Place ID(s), comma-separated for multiple. REQUIRED for 'add-location', 'modify-location', and 'remove-location'. Optional for 'add-keyword'/'update-keyword' to scope keyword(s) to specific location(s) already in the campaign."),
      keyword: z.string().nullish().describe("Keyword(s), comma-separated for multiple. REQUIRED for 'add-keyword', 'update-keyword', and 'remove-keyword'. " + KEYWORD_PLACEHOLDERS),
      name: z.string().nullish().describe("Updated name for the campaign. Used with 'update-settings'."),
      gridSize: z.enum(CAMPAIGN_GRID_SIZES).nullish().describe("Grid size for the campaign or location. Used with 'update-settings', 'add-location', or 'modify-location'."),
      radius: z.coerce.number().min(0.1).max(100).nullish().describe("Grid radius from center point to outermost point (0.1 to 100). Used with 'update-settings', 'add-location', or 'modify-location'."),
      measurement: z.enum(['mi', 'km']).nullish().describe("Measurement unit of the radius. Used with 'update-settings', 'add-location', or 'modify-location'."),
      platforms: z.string().nullish().describe(`Platforms to enable for the location, comma-separated: ${CAMPAIGN_PLATFORMS.join(', ')} (native is the location's own map platform). Used with 'add-location' or 'modify-location'.`),
      keywordType: z.enum(['traditional', 'ai', 'both']).nullish().describe("Type of keyword(s). Used with 'update-settings', 'add-keyword', or 'update-keyword'."),
      aiAnalysis: z.boolean().nullish().describe("Whether campaign scans should include AI analysis. Used with 'update-settings'."),
      date: z.string().nullish().describe("Next run date for the campaign. Format: MM/DD/YYYY. Used with 'update-settings'. Must be provided together with time."),
      time: z.string().nullish().describe("Next run time. Format: friendly time like '9:00 AM'. Used with 'update-settings'. Must be provided together with date."),
      frequency: z.enum(CAMPAIGN_FREQUENCIES).nullish().describe("Updated run frequency for the campaign. Used with 'update-settings'."),
      notify: z.boolean().nullish().describe("Whether email notifications should be enabled for the campaign. Used with 'update-settings'."),
      recipients: z.string().nullish().describe("Recipients of email notifications. Supports multiple email addresses separated by commas. Used with 'update-settings'."),
      emailName: z.string().nullish().describe("From-name used on email notifications. Pass '|empty|' to clear the value. Used with 'update-settings'."),
      emailReplyTo: z.string().nullish().describe("Reply-to address used on email notifications. Pass '|empty|' to clear the value. Used with 'update-settings'."),
      emailSubject: z.string().nullish().describe("Subject line used on email notifications. Pass '|empty|' to clear the value. Used with 'update-settings'."),
      emailBody: z.string().nullish().describe("Body content used on email notifications. Pass '|empty|' to clear the value. Used with 'update-settings'."),
      emailSendAi: z.boolean().nullish().describe("Whether AI analysis should be included in email notifications. Used with 'update-settings'."),
    },
    { title: "Update Campaign", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async ({ campaignKey, action, placeId, keyword, name, gridSize, radius, measurement, platforms, keywordType, aiAnalysis, date, time, frequency, notify, recipients, emailName, emailReplyTo, emailSubject, emailBody, emailSendAi }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const locationActions = new Set(['add-location', 'modify-location', 'remove-location']);
      const keywordActions = new Set(['add-keyword', 'update-keyword', 'remove-keyword']);
      if (locationActions.has(action) && !placeId) {
        return { content: [{ type: "text", text: `placeId is required when action is '${action}'.` }] };
      }
      if (keywordActions.has(action) && !keyword) {
        return { content: [{ type: "text", text: `keyword is required when action is '${action}'.` }] };
      }
      if ((date && !time) || (time && !date)) {
        return { content: [{ type: "text", text: "date and time must be provided together." }] };
      }
      const platformList = normalizeCampaignPlatforms(handleNullOrUndefined(platforms));
      if (platformList.invalid.length) {
        return { isError: true, content: [{ type: "text", text: `Unsupported platform(s): ${platformList.invalid.join(', ')}. Use: ${CAMPAIGN_PLATFORMS.join(', ')}.` }] };
      }
      const resp = await updateLocalFalconCampaign(apiKey, {
        campaignKey,
        action,
        placeId: handleNullOrUndefined(placeId) || undefined,
        keyword: handleNullOrUndefined(keyword) || undefined,
        name: handleNullOrUndefined(name) || undefined,
        gridSize: handleNullOrUndefined(gridSize) || undefined,
        radius: radius != null ? radius.toString() : undefined,
        measurement: measurement ?? undefined,
        platforms: platformList.platforms || undefined,
        keywordType: keywordType ?? undefined,
        aiAnalysis: aiAnalysis ?? undefined,
        date: handleNullOrUndefined(date) || undefined,
        time: handleNullOrUndefined(time) || undefined,
        frequency: frequency ?? undefined,
        notify: notify ?? undefined,
        recipients: handleNullOrUndefined(recipients) || undefined,
        emailName: handleNullOrUndefined(emailName) || undefined,
        emailReplyTo: handleNullOrUndefined(emailReplyTo) || undefined,
        emailSubject: handleNullOrUndefined(emailSubject) || undefined,
        emailBody: handleNullOrUndefined(emailBody) || undefined,
        emailSendAi: emailSendAi ?? undefined,
      });
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
  );

  // Manually run a Campaign
  registerTool(
    "runLocalFalconCampaign",
    "Manually triggers a campaign to run immediately. COSTS CREDITS — the total credits required will be checked against your available credits. Use listLocalFalconCampaignReports to find the campaign_key for the campaign you want to run. IMPORTANT: Campaign runs trigger multiple scans and can take minutes to hours to complete depending on the number of locations and keywords. If the response says 'success: true' with a 'Campaign run submitted successfully' message, this is EXPECTED — the campaign is processing normally. Do NOT treat this as an error. Follow up with listLocalFalconCampaignReports or listLocalFalconScanReports to check for completed results. NEVER retry runLocalFalconCampaign — retrying would consume additional credits. If results are not found after 4-5 polling attempts, stop polling and tell the user: their campaign is still processing (large campaigns can take hours) and they can check https://www.localfalcon.com/reports for results, or come back and ask again later.",
    {
      campaignKey: z.string().describe("The key of the campaign you wish to run."),
    },
    { title: "Run Campaign", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async ({ campaignKey }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await runLocalFalconCampaign(apiKey, campaignKey);
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
    { spendsCredits: true },
  );

  // Pause a Campaign
  registerTool(
    "pauseLocalFalconCampaign",
    "Pauses a campaign to stop it from running on its scheduled frequency. Use listLocalFalconCampaignReports to find the campaign_key for the campaign you want to pause.",
    {
      campaignKey: z.string().describe("The key of the campaign you wish to pause."),
    },
    { title: "Pause Campaign", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ campaignKey }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await pauseLocalFalconCampaign(apiKey, campaignKey);
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
  );

  // Resume a Campaign
  registerTool(
    "resumeLocalFalconCampaign",
    "Resumes a campaign from a deactivated or paused status. Use listLocalFalconCampaignReports to find the campaign_key for the campaign you want to resume.",
    {
      campaignKey: z.string().describe("The key of the campaign you wish to resume."),
      startDate: z.string().optional().describe("Optional date to resume and run the campaign. Format: MM/DD/YYYY."),
      startTime: z.string().optional().describe("Optional time of day the campaign should next run. Format: friendly time like '9:00 AM'."),
    },
    { title: "Resume Campaign", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async ({ campaignKey, startDate, startTime }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await resumeLocalFalconCampaign(apiKey, campaignKey, handleNullOrUndefined(startDate), handleNullOrUndefined(startTime));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
  );

  // Reactivate a Campaign
  registerTool(
    "reactivateLocalFalconCampaign",
    "Reactivates a campaign that was deactivated due to insufficient credits. Use listLocalFalconCampaignReports to find the campaign_key for the campaign you want to reactivate.",
    {
      campaignKey: z.string().describe("The key of the campaign you wish to reactivate."),
    },
    { title: "Reactivate Campaign", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async ({ campaignKey }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await reactivateLocalFalconCampaign(apiKey, campaignKey);
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
  );

  // List all Reviews Analysis Reports
  registerTool(
    "listLocalFalconReviewsAnalysisReports",
    `Lists Reviews Analysis reports in the account. These are existing AI-powered review analyses that evaluate up to 1M Google reviews for a target business plus up to 3 competitors. Separate from ranking scan reports. Filter by placeId, frequency, or reviewsKey. Use fieldmask to control returned fields. Recommended fieldmask: "reviews_key,name,review_date,locations,frequency,statistics.metrics.primaryBusiness". Use getLocalFalconReviewsAnalysisReport with a report key to see full results.`,
    {
      reviewsKey: z.string().optional().describe("Filter by parent Reviews Analysis record key to retrieve only reports from that specific configuration."),
      placeId: z.string().optional().describe("Filter by platform Place ID(s). Supports multiple IDs separated by commas."),
      frequency: z.enum(['one_time', 'daily', 'weekly', 'two_weeks', 'three_weeks', 'four_weeks', 'monthly']).optional().describe("Filter by analysis frequency."),
      limit: z.number().min(1).max(100).optional().describe("Number of results to retrieve (1-100). Defaults to 10."),
      nextToken: z.string().optional().describe("Pagination token for retrieving the next page of results."),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "List Reviews Analysis Reports", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ reviewsKey, placeId, frequency, limit, nextToken, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconReviewsAnalysisReports(
        apiKey,
        handleNullOrUndefined(reviewsKey),
        handleNullOrUndefined(placeId),
        handleNullOrUndefined(frequency),
        limit ?? undefined,
        handleNullOrUndefined(nextToken),
        handleNullOrUndefined(fieldmask)
      );
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
  );

  // Get specific Reviews Analysis Report
  registerTool(
    "getLocalFalconReviewsAnalysisReport",
    "Retrieves a specific Reviews Analysis report with full metrics: Review Volume Score (RVS), Review Quality Score (RQS), review velocity, freshness, total reviews, rating analysis, response rates, Local Guide reviews, photo reviews, and sentiment/topic analysis. Includes competitor comparison data if competitors were configured. STRONGLY RECOMMEND fieldmask — review reports can exceed 100KB given sentiment/topic breakdowns across up to 1M reviews. Recommended fieldmask for overview: 'reviews_key,name,review_date,locations,frequency,statistics.metrics.primaryBusiness'. For competitor comparison add 'statistics.metrics.competitors'; for sentiment detail add 'statistics.sentiment'. Get the report key from listLocalFalconReviewsAnalysisReports.",
    {
      reportKey: z.string().min(1).regex(/^[a-f0-9]{15}$/, "reportKey must be 15 lowercase hex characters (a-f, 0-9)").describe("The key of the Reviews Analysis report you wish to retrieve. 15-character lowercase hex string."),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "Get Reviews Analysis Report", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ reportKey, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconReviewsAnalysisReport(apiKey, reportKey, handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
  );

  // Get list of Falcon Guard Reports
  registerTool(
    "listLocalFalconGuardReports",
    `Lists locations monitored by Falcon Guard. Guard monitors Google Business Profiles for unwanted changes, checking twice daily. Availability depends on existing account entitlements. OAuth-connected locations include enhanced metrics: calls, website clicks, directions, impressions (up to 18 months historical). Non-OAuth locations only show GBP change history. Use fieldmask to control returned fields. Recommended fieldmask: "report_key,place_id,location.name,location.address,location.rating,location.reviews,status,date_added,date_last". Filter by date range or status (protected/paused).`,
    {
      startDate: z.string().date().optional().describe("A lower limit date you wish to retrieve. Expects date formatted as YYYY-MM-DD (ISO 8601)."),
      endDate: z.string().date().optional().describe("Upper limit date you wish to retrieve. Expects date formatted as YYYY-MM-DD (ISO 8601)."),
      status: z.enum(['protected', 'paused']).optional().describe("Filter results by status: protected or paused."),
      limit: z.coerce.number().int().min(3).max(100).optional().describe("Results per page (3-100). Defaults to 10."),
      nextToken: z.string().optional().describe("Pass the next_token from the previous response to get the next page. Keep the same filters and limit as that request."),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "List Falcon Guard Reports", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ startDate, endDate, status, limit, nextToken, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconGuardReports(apiKey, limit?.toString() ?? DEFAULT_LIMIT, handleNullOrUndefined(startDate), handleNullOrUndefined(endDate), handleNullOrUndefined(status), handleNullOrUndefined(nextToken), handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  // Get a Specific Falcon Guard Report
  registerTool(
    "getLocalFalconGuardReport",
    "Retrieves a Falcon Guard report IF it exists for the location given a place_id. Shows Google Business Profile monitoring data. OAuth-connected locations include full metrics (calls, clicks, directions) plus historical changes. Manually added locations only show historical GBP changes. Returns an error if Guard is not enabled for this location.",
    {
      placeId: z.string().min(1).describe("The place_id of the Falcon Guard Report you wish to retrieve. Cannot be empty. Place IDs span multiple formats (Google 'ChIJ...', Apple, brand-only); no regex constraint applied."),
      startDate: z.string().optional().describe("A lower limit date for changes and metrics. Expects date formatted as MM/DD/YYYY."),
      endDate: z.string().optional().describe("Upper limit date for changes and metrics. Expects date formatted as MM/DD/YYYY."),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "Get Falcon Guard Report", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ placeId, startDate, endDate, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconGuardReport(apiKey, placeId, handleNullOrUndefined(startDate), handleNullOrUndefined(endDate), handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
  );

  // Add location(s) to Falcon Guard
  registerTool(
    "addLocationsToFalconGuard",
    "Adds one or multiple locations to be protected by Falcon Guard. Each business location must already be added to your Saved Locations in your Local Falcon dashboard before it can be protected. Use listAllLocalFalconLocations to verify locations exist first.",
    {
      placeId: z.string().describe("Platform Place ID(s) to protect. Supports multiple Place IDs separated by commas."),
    },
    { title: "Add Locations to Falcon Guard", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ placeId }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await addLocationsToFalconGuard(apiKey, placeId);
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
  );

  // Pause Falcon Guard protection for location(s)
  registerTool(
    "pauseFalconGuardProtection",
    "Pauses protection for one or multiple locations in Falcon Guard. You must provide either guardKey or placeId (or both). Use listLocalFalconGuardReports to find guard_key values for protected locations.",
    {
      guardKey: z.string().optional().describe("Falcon Guard report key(s) to pause. Supports multiple keys separated by commas."),
      placeId: z.string().optional().describe("Google Place ID(s) to pause protection for. Supports multiple IDs separated by commas. Required if guardKey is not provided."),
    },
    { title: "Pause Falcon Guard Protection", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ guardKey, placeId }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      if (!guardKey && !placeId) {
        return { content: [{ type: "text", text: "Either guardKey or placeId must be provided." }] };
      }
      const resp = await pauseFalconGuardProtection(apiKey, handleNullOrUndefined(guardKey), handleNullOrUndefined(placeId));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
  );

  // Resume Falcon Guard protection for location(s)
  registerTool(
    "resumeFalconGuardProtection",
    "Resumes protection for one or multiple locations in Falcon Guard that were previously paused. You must provide either guardKey or placeId (or both). Use listLocalFalconGuardReports to find guard_key values for paused locations.",
    {
      guardKey: z.string().optional().describe("Falcon Guard report key(s) to resume. Supports multiple keys separated by commas."),
      placeId: z.string().optional().describe("Google Place ID(s) to resume protection for. Supports multiple IDs separated by commas. Required if guardKey is not provided."),
    },
    { title: "Resume Falcon Guard Protection", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ guardKey, placeId }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      if (!guardKey && !placeId) {
        return { content: [{ type: "text", text: "Either guardKey or placeId must be provided." }] };
      }
      const resp = await resumeFalconGuardProtection(apiKey, handleNullOrUndefined(guardKey), handleNullOrUndefined(placeId));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
  );

  // Remove Falcon Guard protection for location(s)
  registerTool(
    "removeFalconGuardProtection",
    "Removes protection for one or multiple locations from Falcon Guard entirely. This deletes the Guard monitoring for the specified locations. You must provide either guardKey or placeId (or both). Use listLocalFalconGuardReports to find guard_key values.",
    {
      guardKey: z.string().optional().describe("Falcon Guard report key(s) to remove. Supports multiple keys separated by commas."),
      placeId: z.string().optional().describe("Google Place ID(s) to remove protection for. Supports multiple IDs separated by commas. Required if guardKey is not provided."),
    },
    { title: "Remove Falcon Guard Protection", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ guardKey, placeId }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      if (!guardKey && !placeId) {
        return { content: [{ type: "text", text: "Either guardKey or placeId must be provided." }] };
      }
      const resp = await removeFalconGuardProtection(apiKey, handleNullOrUndefined(guardKey), handleNullOrUndefined(placeId));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
  );

  // Get list of Trend Reports
  registerTool(
    "listLocalFalconTrendReports",
    `Lists trend reports showing ranking changes over time. These are AUTO-GENERATED when 2+ scans are run with IDENTICAL settings (same Place ID, keyword, coordinates, grid size, radius, platform). Each trend report tracks one location + one keyword combination. Requires at least 2 matching scans to exist. NOT generated for campaign scans — that historical data is in the campaign report. Use fieldmask to control returned fields. Recommended fieldmask: "report_key,last_date,keyword,location.name,location.address,scan_count,arp,arp_move,atrp,atrp_move,solv,solv_move". Filter by placeId, keyword, platform, or date range.`,
    {
      limit: z.coerce.number().int().min(1).max(100).optional().describe("Results per page (1-100). Defaults to 10."),
      nextToken: z.string().optional().describe("Pass the next_token from the previous response to get the next page. Keep the same filters and limit as that request."),
      placeId: z.string().optional().describe("Filter only results for specific Google Place ID. Supports multiple Google Place IDs, seperated by commas."),
      keyword: z.string().optional().describe("Filter only results similar to specified keyword (loose match)."),
      startDate: z.string().optional().describe("A lower limit date of a scan report you wish to retrieve. Expects date formatted as MM/DD/YYYY."),
      endDate: z.string().optional().describe("Upper limit date of a scan report you wish to retrieve. Expects date formatted as MM/DD/YYYY."),
      platform: z.enum(['google', 'apple', 'gaio', 'chatgpt','gemini','grok', 'aimode']).optional().describe("Filter only results for a specific platform."),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "List Trend Reports", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ limit, nextToken, placeId, keyword, startDate, endDate, platform, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconTrendReports(apiKey, limit?.toString() ?? DEFAULT_LIMIT, handleNullOrUndefined(nextToken), handleNullOrUndefined(placeId), handleNullOrUndefined(keyword), handleNullOrUndefined(startDate), handleNullOrUndefined(endDate), handleNullOrUndefined(platform), handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  // Get a Specific Trend Report
  registerTool(
    "getLocalFalconTrendReport",
    `Retrieves a specific trend report showing historical ARP, ATRP, and SoLV changes across multiple scan dates for one location + one keyword. Returns: scans array (historical snapshots with date, ARP, ATRP, SoLV, grid images per scan), locations array (competitor leaderboard with aggregated metrics across all scans), location object (full GBP profile of the target business), and top-level metadata (keyword, grid config, PDF link). Heavy nested data (data_points, per-scan locations) is automatically stripped to save context.

**STRONGLY RECOMMEND** fieldmask — trend reports with many historical scans can grow large (scans[] array scales with snapshot count).

**Recommended fieldmask (Maps-platform trend reports):** "last_date,keyword,location.name,scan_count,scans.*.date,scans.*.arp,scans.*.atrp,scans.*.solv"

**Recommended fieldmask (AI-platform trend reports):** swap \`scans.*.solv\` for \`scans.*.saiv\`.

${SEVERAL_REPORT_KEYS}

Get the report_key from listLocalFalconTrendReports.`,
    {
      reportKey: z.string().min(1).regex(REPORT_KEYS_PATTERN, REPORT_KEYS_MESSAGE).describe("The report key of the trend report. 15-character lowercase hex string." + SEVERAL_REPORT_KEYS_FIELD),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "Get Trend Report", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ reportKey, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const reportKeys = parseReportKeys(reportKey);
      if (reportKeys.length > 1) {
        return severalReports(apiKey, reportKeys, fieldmask, "trend-reports", TREND_SUMMARY_FIELDMASK, "getLocalFalconTrendReport");
      }
      const resp = await fetchLocalFalconTrendReport(apiKey, reportKeys[0] ?? reportKey, handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );


  // Get list of Autoscans
  registerTool(
    "listLocalFalconAutoScans",
    "Lists ONLY individually scheduled automatic scans. NOTE: This does NOT include campaign-scheduled scans, which are the more common way to schedule recurring scans. To see campaign schedules, use listLocalFalconCampaignReports instead. Most users schedule scans through campaigns for better organization and reporting.",
    {
      limit: z.coerce.number().int().min(1).max(100).optional().describe("Results per page (1-100). Defaults to 10."),
      nextToken: z.string().optional().describe("Pass the next_token from the previous response to get the next page. Keep the same filters and limit as that request."),
      placeId: z.string().optional().describe("The Place ID of the location."),
      keyword: z.string().optional().describe("The keyword to search for."),
      gridSize: z.enum(['3', '5', '7', '9', '11', '13', '15', '17', '19', '21']).optional().describe("The grid size of the scan."),
      frequency: z.enum(["one-time", "daily", "weekly", "biweekly", "monthly"]).optional().describe("The frequency of the scan."),
      status: z.enum(['scheduled', 'paused']).optional().describe("The status of the scan."),
      platform: z.enum(['google', 'apple', 'gaio', 'chatgpt','gemini','grok', 'aimode']).optional().describe("The platform of the scan."),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "List Scheduled Auto-Scans", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ limit, nextToken, placeId, keyword, gridSize, frequency, status, platform, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconAutoScans(apiKey, handleNullOrUndefined(nextToken), handleNullOrUndefined(placeId), handleNullOrUndefined(keyword), handleNullOrUndefined(gridSize), handleNullOrUndefined(frequency), handleNullOrUndefined(status), handleNullOrUndefined(platform), handleNullOrUndefined(fieldmask), limit?.toString() ?? DEFAULT_LIMIT);
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  // Get list of Location Reports
  registerTool(
    "listLocalFalconLocationReports",
    "Lists location reports that aggregate scan data across multiple keywords for a specific business location. AUTO-GENERATED after a location has been scanned for 2+ different keywords outside of campaigns. NOT generated for campaign scans. Useful for seeing how a location performs across its keyword portfolio. Use fieldmask to control returned fields.",
    {
      placeId: z.string().optional().describe("The Place ID of the location."),
      keyword: z.string().optional().describe("The keyword to search for."),
      startDate: z.string().optional().describe("A lower limit date of a scan report you wish to retrieve. Expects date formatted as MM/DD/YYYY."),
      endDate: z.string().optional().describe("Upper limit date of a scan report you wish to retrieve. Expects date formatted as MM/DD/YYYY."),
      limit: z.coerce.number().int().min(1).max(100).optional().describe("Results per page (1-100). Defaults to 10."),
      nextToken: z.string().optional().describe("Pass the next_token from the previous response to get the next page. Keep the same filters and limit as that request."),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "List Location Reports", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ placeId, keyword, startDate, endDate, limit, nextToken, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconLocationReports(apiKey, limit?.toString() ?? DEFAULT_LIMIT, handleNullOrUndefined(placeId), handleNullOrUndefined(keyword), handleNullOrUndefined(startDate), handleNullOrUndefined(endDate), handleNullOrUndefined(nextToken), handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  // Get a Specific Location Report
  registerTool(
    "getLocalFalconLocationReport",
    "Retrieves a specific location report aggregating scan data across multiple keywords for one business location. Shows which keywords perform best/worst for that location. STRONGLY RECOMMEND fieldmask — location reports aggregating many keywords can grow large. Recommended fieldmask: 'report_key,last_date,place_id,location.name,location.address,keyword_count,keywords.*.keyword,keywords.*.arp,keywords.*.atrp,keywords.*.solv'. " + SEVERAL_REPORT_KEYS + " Get the report_key from listLocalFalconLocationReports.",
    {
      reportKey: z.string().min(1).regex(REPORT_KEYS_PATTERN, REPORT_KEYS_MESSAGE).describe("The report key of the location report. 15-character lowercase hex string." + SEVERAL_REPORT_KEYS_FIELD),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "Get Location Report", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ reportKey, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const reportKeys = parseReportKeys(reportKey);
      if (reportKeys.length > 1) {
        return severalReports(apiKey, reportKeys, fieldmask, "location-reports", LOCATION_SUMMARY_FIELDMASK, "getLocalFalconLocationReport");
      }
      const resp = await fetchLocalFalconLocationReport(apiKey, reportKeys[0] ?? reportKey, handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  // Get list of Keyword Reports
  registerTool(
    "listLocalFalconKeywordReports",
    "Lists keyword reports that aggregate scan data across multiple locations for a specific keyword. AUTO-GENERATED after a keyword has been scanned for 2+ different locations outside of campaigns. NOT generated for campaign scans. Useful for comparing how different locations perform for the same keyword. Use fieldmask to control returned fields.",
    {
      limit: z.coerce.number().int().min(1).max(100).optional().describe("Results per page (1-100). Defaults to 10."),
      nextToken: z.string().optional().describe("Pass the next_token from the previous response to get the next page. Keep the same filters and limit as that request."),
      keyword: z.string().optional().describe("The keyword to search for."),
      startDate: z.string().optional().describe("A lower limit date of a scan report you wish to retrieve. Expects date formatted as MM/DD/YYYY."),
      endDate: z.string().optional().describe("Upper limit date of a scan report you wish to retrieve. Expects date formatted as MM/DD/YYYY."),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "List Keyword Reports", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ limit, nextToken, keyword, startDate, endDate, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconKeywordReports(apiKey, limit?.toString() ?? DEFAULT_LIMIT, handleNullOrUndefined(nextToken), handleNullOrUndefined(keyword), handleNullOrUndefined(startDate), handleNullOrUndefined(endDate), handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  // Get specific Keyword Report
  registerTool(
    "getLocalFalconKeywordReport",
    "Retrieves a specific keyword report aggregating scan data across multiple locations for one keyword. Shows which locations perform best/worst for that keyword. STRONGLY RECOMMEND fieldmask — keyword reports aggregating many locations can grow large. Recommended fieldmask: 'report_key,last_date,keyword,location_count,locations.*.place_id,locations.*.name,locations.*.arp,locations.*.atrp,locations.*.solv'. " + SEVERAL_REPORT_KEYS + " Get the report_key from listLocalFalconKeywordReports.",
    {
      reportKey: z.string().min(1).regex(REPORT_KEYS_PATTERN, REPORT_KEYS_MESSAGE).describe("The report_key of the keyword report. 15-character lowercase hex string." + SEVERAL_REPORT_KEYS_FIELD),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "Get Keyword Report", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ reportKey, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const reportKeys = parseReportKeys(reportKey);
      if (reportKeys.length > 1) {
        return severalReports(apiKey, reportKeys, fieldmask, "keyword-reports", KEYWORD_SUMMARY_FIELDMASK, "getLocalFalconKeywordReport");
      }
      const resp = await fetchLocalFalconKeywordReport(apiKey, reportKeys[0] ?? reportKey, handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  // Get list of Competitor Reports
  registerTool(
    "getLocalFalconCompetitorReports",
    `Lists competitor analysis reports. One is AUTO-GENERATED with every scan, showing top-ranking businesses in the scanned area. Filter by placeId, keyword, date range, or grid size. Use fieldmask to control returned fields. Recommended fieldmask: "report_key,date,keyword,location.name,grid_size,platform".`,
    {
      startDate: z.string().date().optional().describe("A lower limit (oldest) date you wish to retrieve. Expects date formatted as YYYY-MM-DD (ISO 8601)."),
      endDate: z.string().date().optional().describe("Upper limit (newest) date you wish to retrieve. Expects date formatted as YYYY-MM-DD (ISO 8601)."),
      placeId: z.string().optional().describe("Filter only results for specific Google Place ID. Supports multiple Google Place IDs, seperated by commas."),
      keyword: z.string().optional().describe("Filter only results similar to specified keyword (loose match)."),
      gridSize: z.enum(['3', '5', '7', '9', '11', '13', '15']).optional().describe("Filter only for specific grid sizes. Expects 3, 5, 7, 9, 11, 13, or 15."),
      limit: z.coerce.number().int().min(1).max(100).optional().describe("Results per page (1-100). Defaults to 10."),
      nextToken: z.string().optional().describe("Pass the next_token from the previous response to get the next page. Keep the same filters and limit as that request."),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "List Competitor Reports", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ startDate, endDate, placeId, keyword, gridSize, limit, nextToken, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconCompetitorReports(apiKey, limit?.toString() ?? DEFAULT_LIMIT, handleNullOrUndefined(startDate), handleNullOrUndefined(endDate), handleNullOrUndefined(placeId), handleNullOrUndefined(keyword), handleNullOrUndefined(gridSize), handleNullOrUndefined(nextToken), handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  // Get specific Competitor Report
  registerTool(
    "getLocalFalconCompetitorReport",
    `Retrieves a specific competitor report showing the competitive landscape from a scan. Includes top-ranking businesses with their ARP, ATRP, SoLV (Maps) / SAIV (AI), review counts, ratings, and geographic coordinates. NOTE: Per-competitor data_points (showing each competitor's rank at every grid coordinate) are stripped by default — they are extremely large. ONLY include "data_points" in the fieldmask when the user explicitly asks for per-grid-point competitive positioning, raw coordinate-level data, or a point-by-point breakdown. For general competitive overviews, the summary metrics are sufficient. Use fieldmask to control which competitor fields are returned.

**Recommended fieldmask (Maps scans):** "date,keyword,grid_size,radius,businesses.*.name,businesses.*.place_id,businesses.*.arp,businesses.*.atrp,businesses.*.solv,businesses.*.reviews,businesses.*.rating,businesses.*.lat,businesses.*.lng"

**Recommended fieldmask (AI scans):** swap \`businesses.*.solv\` for \`businesses.*.saiv\`. AI-platform competitor reports return the same overall shape but per-competitor metadata is leaner (no rating/reviews/phone/categories) and the visibility metric is \`saiv\` instead of \`solv\`. The businesses array may also be empty for AI scans where no structured competitors were cited.

Available for all platform types.

${SEVERAL_REPORT_KEYS}

Get the report_key from getLocalFalconCompetitorReports.`,
    {
      reportKey: z.string().min(1).regex(REPORT_KEYS_PATTERN, REPORT_KEYS_MESSAGE).describe("The report_key of the Competitor Report you wish to retrieve. 15-character lowercase hex string." + SEVERAL_REPORT_KEYS_FIELD),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "Get Competitor Report", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ reportKey, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const reportKeys = parseReportKeys(reportKey);
      if (reportKeys.length > 1) {
        return severalReports(apiKey, reportKeys, fieldmask, "competitor-reports", COMPETITOR_SUMMARY_FIELDMASK, "getLocalFalconCompetitorReport");
      }
      const resp = await fetchLocalFalconCompetitorReport(apiKey, reportKeys[0] ?? reportKey, handleNullOrUndefined(fieldmask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
  );

  // On-Demand Endpoints for Single-Point Checks
  registerTool(
    "getLocalFalconGrid",
    "Helper tool that generates an array of lat/lng grid coordinates based on your specified grid size and radius. Useful for geographic planning. For comprehensive ranking analysis, skip this and use runLocalFalconScan instead, which handles grid creation automatically and provides full reports.",
    {
      lat: z.coerce.number().min(-90).max(90).describe("The latitude of the center of the grid."),
      lng: z.coerce.number().min(-180).max(180).describe("The longitude of the center of the grid."),
      gridSize: z.string().describe("Expects 3, 5, 7, 9, 11, 13, or 15."),
      radius: z.coerce.number().min(0.1).max(100).describe("The radius of the grid, expressed in the selected measurement unit (mi or km)."),
      measurement: z.enum(['mi', 'km']).optional().describe("Expects 'mi' or 'km'."),
    },
    { title: "Generate Grid Coordinates", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ lat, lng, gridSize, radius, measurement }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconGrid(apiKey, lat.toString(), lng.toString(), gridSize, radius.toString(), handleNullOrUndefined(measurement));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  // On-Demand Endpoint - Single Point Ranking Check
  registerTool(
    "getLocalFalconRankingAtCoordinate",
    "SINGLE-POINT CHECK ONLY - LIMITED USE TOOL. Checks ranking at exactly ONE coordinate. NOT for comprehensive analysis. WARNING: This is like checking the weather by looking out one window - you miss the full picture. Only use for: debugging specific locations, verifying edge cases, or quick spot checks. For ANY serious ranking analysis, reporting, or visibility assessment, use runLocalFalconScan instead which provides complete geographic coverage. Never use this for client reports or strategic decisions.",
    {
      lat: z.coerce.number().min(-90).max(90).describe("The latitude of the coordinate."),
      lng: z.coerce.number().min(-180).max(180).describe("The longitude of the coordinate."),
      keyword: z.string().describe("The keyword to search for."),
      zoom: z.coerce.number().int().min(0).max(18).default(13).describe("The zoom level of the map. From 0 to 18."),
    },
    { title: "Check Ranking at Coordinate", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async ({ lat, lng, keyword, zoom }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconRankingAtCoordinate(apiKey, lat.toString(), lng.toString(), keyword, zoom.toString());
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );


  // On-Demand Endpoint - Single Point Keyword Search
  registerTool(
    "getLocalFalconKeywordAtCoordinate",
    "LIMITED TOOL - Shows raw search results at ONE SINGLE point without ranking analysis. Does not provide ranking positions or competitive insights. Only use for debugging or checking raw SERP data. For actual ranking analysis, use runLocalFalconScan.",
    {
      lat: z.coerce.number().min(-90).max(90).describe("The latitude of the coordinate."),
      lng: z.coerce.number().min(-180).max(180).describe("The longitude of the coordinate."),
      keyword: z.string().describe("The desired search term or keyword."),
      zoom: z.coerce.number().int().min(0).max(18).default(13).describe("The desired zoom level of the map. From 0 to 18."),
    },
    { title: "Check Keyword at Coordinate", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async ({ lat, lng, keyword, zoom }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await fetchLocalFalconKeywordAtCoordinate(apiKey, lat.toString(), lng.toString(), keyword, zoom.toString());
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  // Search for Business Location on Google or Apple
  registerTool(
    "searchForLocalFalconBusinessLocation",
    "Searches Google Maps or Apple Maps for a business that is not yet saved in this account. Check listAllLocalFalconLocations first: businesses already saved are left out of these results, and finding them there uses no credits. Returns a list of locations that match the search term. Costs exactly 2 existing Local Falcon credits per successful search. Make search settings and existing-credit use clear before execution. Obtain confirmation only if the user has not already explicitly approved this search and settings; do not require a redundant second confirmation.",
    {
      term: z.string().describe("The business location name to search for"),
      platform: z.enum(['google', 'apple']).default('google').describe("The platform to search against"),
      proximity: z.string().optional().describe("Optional proximity filter (e.g., city, state, country)").default(""),
    },
    { title: "Search Google or Apple Maps for a Business", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async ({ term, platform, proximity }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = withSavedMatchNote(await searchForLocalFalconBusinessLocation(apiKey, term, platform, proximity ? proximity : undefined));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    },
    { spendsCredits: true },
  )

  // Save Business Location to Local Falcon Account
  registerTool(
    "saveLocalFalconBusinessLocationToAccount",
    "Saves a business location to your Local Falcon account. This is required to run a scan if it doesn't exist in your account.",
    {
      platform: z.enum(['google', 'apple']).default('google').describe("The platform to add the location from (google or apple)"),
      placeId: z.string().describe("The Business Location ID to add"),
      name: z.string().describe("Business name (required for Apple)").optional(),
      lat: z.coerce.number().min(-90).max(90).describe("Latitude (required for Apple)").optional(),
      lng: z.coerce.number().min(-180).max(180).describe("Longitude (required for Apple)").optional(),
    },
    { title: "Save Business Location", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async ({ platform, placeId, name, lat, lng }, ctx) => {
      const apiKey = getApiKey(ctx);

      if (!apiKey) {
        return {
          content: [
            {
              type: "text",
              text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers",
            },
          ],
        };
      }

      // A failure is thrown, like every other tool, so it reaches the client as an
      // error with its real reason (and the ChatGPT profile's own failure policy).
      const resp = await saveLocalFalconBusinessLocationToAccount(apiKey, platform, placeId, handleNullOrUndefined(name), handleNullOrUndefined(lat?.toString()), handleNullOrUndefined(lng?.toString()));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(resp, null, 2),
          },
        ],
      };
    }
  );

  // View Local Falcon Account Information
  registerTool(
    "viewLocalFalconAccountInformation",
    "Retrieves Local Falcon account information. Returns user, credit package, subscription, and credits.",
    {
      returnField: z.enum(['user', 'credit package', 'subscription', 'credits']).optional().describe("Optional specific return information"),
      fieldmask: z.string().optional().describe("Comma-separated list of fields to return. Dot notation for nested paths (e.g., 'location.name'). The `.*.` wildcard works on arrays (e.g., 'scans.*.arp' on trend/campaign reports, where scans is an array) AND on dicts of objects (e.g., 'places.*.solv' on scan reports, where places is keyed by place_id with object values). For dicts of scalars like 'rankings.by_arp' (where values are numbers/strings keyed by place_id, not objects), request the whole dict by path alone — `.*.X` returns nothing because scalars can't be descended into. Omit to return all fields. STRONGLY recommended on every call: default responses can exceed 100KB."),
    },
    { title: "View Account Information", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ returnField, fieldmask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }

      // The API's "credits" returnField looks for an active credit *package*, which
      // may return empty even when the account has usable credits. When the user asks
      // for "credits", fetch the full account response and extract the credits summary
      // so they always see their actual balance.
      if (returnField === 'credits') {
        const fullResp = await fetchLocalFalconAccountInfo(apiKey, undefined, handleNullOrUndefined(fieldmask));
        const data = fullResp?.data ?? fullResp;
        // Extract credits info from wherever it lives in the full response
        const credits = data?.credits ?? data?.user?.credits ?? null;
        if (profile === "chatgpt" && fullResp?.success === false) {
          return { content: [{ type: "text", text: JSON.stringify(fullResp) }] };
        }
        if (credits !== null && credits !== undefined) {
          return { content: [{ type: "text", text: JSON.stringify({ success: true, data: { credits: profile === "chatgpt" ? sanitizeAccountResponse(credits) : credits } }, null, 2) }] };
        }
        if (profile === "chatgpt") return textError("The existing credit balance could not be retrieved. No additional account information was returned.");
        // Preserve the normal-profile fallback for existing clients.
        return { content: [{ type: "text", text: JSON.stringify(fullResp, null, 2) }] };
      }

      // The link that connects another Google account rides on the full and the
      // "user" replies (googleConnect.ts). It is asked for alongside the account
      // call, after it so the account call is first in the rate limiter's queue.
      // googleConnections never throws, so it cannot fail this call. The same
      // answer feeds the account_setup summary (accountSetup.ts).
      const accountCall = fetchLocalFalconAccountInfo(apiKey, handleNullOrUndefined(returnField) as any, handleNullOrUndefined(fieldmask));
      const connectCall = returnField === undefined || returnField === null || returnField === 'user'
        ? googleConnections(apiKey)
        : undefined;
      const resp = await accountCall;
      const setupCall = connectCall && resp?.success !== false
        ? setupForAccount(apiKey, connectCall)
        : undefined;
      let result = profile === "chatgpt" && resp?.success !== false ? sanitizeAccountResponse(resp) : resp;
      // New accounts with no scans yet get a starter-campaign suggestion as
      // response data (starterCampaign.ts). Added after sanitizing; its ChatGPT
      // copy is already neutral.
      const gettingStarted = await starterSuggestionFor(
        apiKey,
        resp,
        profile,
        fetchLocalFalconAccountInfo,
        (key, limit) => fetchLocalFalconReports(key, limit)
      );
      // With no saved locations, account_setup is the only next step offered: the
      // other two blocks would contradict it.
      const setup = await setupCall;
      const setupOnly = setup?.saved_locations === 0;
      if (gettingStarted && !setupOnly && result && typeof result === "object" && !Array.isArray(result)) {
        result = { ...result, getting_started: gettingStarted };
      }
      // Added last, after sanitizing, as the first keys. The same text on both profiles.
      if (connectCall && resp?.success !== false) {
        if (!setupOnly) result = withGoogleConnect(result, googleConnectBlockFrom(await connectCall));
        result = withAccountSetup(result, setup);
      }
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  )

  // Search Knowledge Base
  registerTool(
    "searchLocalFalconKnowledgeBase",
    "Searches the Local Falcon Knowledge Base for help articles, how-to guides, and platform documentation. USE THIS TOOL when a user asks how to do something in Local Falcon, needs help understanding a feature, wants setup or configuration instructions, or is looking for best practices and tips. This is the go-to tool for any 'how do I...', 'what is...', 'how does... work', or 'help me with...' questions about the Local Falcon platform. Returns a list of matching articles with titles and summaries. Use getLocalFalconKnowledgeBaseArticle after this to retrieve the full step-by-step content of a specific article.",
    {
      q: z.string().optional().describe("Search query to find relevant articles. Use natural language keywords like 'how to run a scan', 'campaign setup', 'grid size', 'credits', etc."),
      categoryId: z.string().optional().describe("Optional category ID to narrow results to a specific topic area."),
      limit: z.coerce.number().int().min(1).optional().describe("Maximum number of articles to return."),
      nextToken: z.string().optional().describe("Pagination token for additional results."),
    },
    { title: "Search Knowledge Base", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ q, categoryId, limit, nextToken }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await searchLocalFalconKnowledgeBase(apiKey, handleNullOrUndefined(q), handleNullOrUndefined(categoryId), handleNullOrUndefined(limit?.toString()), handleNullOrUndefined(nextToken));
      let result = profile === "chatgpt" ? filterKnowledgeBaseSearch(resp) : resp;
      // Results that include the article about connecting Google accounts carry
      // the link itself (googleConnect.ts). No link is asked for otherwise.
      if (mentionsGoogleConnect(result)) {
        result = withGoogleConnect(result, await googleConnectBlock(apiKey));
      }
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  // Get Knowledge Base Article
  registerTool(
    "getLocalFalconKnowledgeBaseArticle",
    "Retrieves the complete content of a specific Local Falcon Knowledge Base article, including full step-by-step instructions in markdown format. Use this AFTER searchLocalFalconKnowledgeBase to get the full guide for a specific article. If the user references an article by number (e.g. 'KB70', 'article 70', '#70'), strip any prefix and pass just the numeric ID. This is the tool that gives you the actual detailed instructions, walkthroughs, and explanations — the search tool only returns summaries.",
    {
      articleId: z.string().min(1).regex(/^(KB)?\d+$/i, "articleId must be numeric (e.g. '70') or KB-prefixed (e.g. 'KB70')").describe("The numeric ID of the Knowledge Base article to retrieve (e.g. '70'). If the user says 'KB70' or 'article 70', just pass '70'."),
    },
    { title: "Get Knowledge Base Article", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ articleId }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      // Strip any non-numeric prefix (e.g. "KB70" -> "70")
      const cleanId = normalizeArticleId(articleId);
      if (profile === "chatgpt" && isBlockedArticle(cleanId)) return textError(KB_UNAVAILABLE);
      // The article about connecting Google accounts carries the link itself
      // (googleConnect.ts), asked for alongside the article and after it.
      const articleCall = getLocalFalconKnowledgeBaseArticle(apiKey, cleanId);
      const connectCall = GOOGLE_CONNECT_ARTICLE_IDS.includes(cleanId) ? googleConnectBlock(apiKey) : undefined;
      const resp = await articleCall;
      const result = connectCall && resp?.success !== false ? withGoogleConnect(resp, await connectCall) : resp;
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );


  // ══════════════════════════════════════════════════════════════════════════
  // Feedback — bug reports, feature requests and feedback to the LF team
  // ══════════════════════════════════════════════════════════════════════════

  const FEEDBACK_TYPES = ["bug", "feature_request", "feedback"] as const;
  const FEEDBACK_STATUSES = ["new", "triaged", "in_progress", "resolved", "closed", "wont_fix"] as const;
  const FEEDBACK_CATEGORIES = ["scans", "reports", "campaigns", "falcon_guard", "locations", "gbp", "reviews", "account", "billing", "api", "mcp", "other"] as const;

  // The shape ChatGPT's openai/fileParams validator requires: all four
  // properties declared, only download_url and file_id required.
  const feedbackFileSchema = z.object({
    download_url: z.string(),
    file_id: z.string(),
    mime_type: z.string().optional(),
    file_name: z.string().optional(),
  });

  const submitFeedbackShape: Record<string, z.ZodTypeAny> = {
    type: z.enum(FEEDBACK_TYPES).describe("What you're sending: 'bug' (something isn't working), 'feature_request' (something you'd like Local Falcon to do) or 'feedback' (anything else)."),
    message: z.string().min(1).max(10000).describe("The details, up to 10,000 characters. Write it in the user's words where possible."),
    subject: z.string().max(255).optional().describe("A short summary, up to 255 characters. Defaults to the start of the message."),
    category: z.enum(FEEDBACK_CATEGORIES).optional().describe("The part of Local Falcon this is about. Use 'mcp' when it concerns this AI integration. Defaults to 'other'."),
    severity: z.enum(["low", "medium", "high", "critical"]).optional().describe("Bug reports only. How badly the bug affects the user. Defaults to 'medium'."),
    stepsToReproduce: z.string().max(10000).optional().describe("Bug reports only. How to make the bug happen."),
    expectedResult: z.string().max(10000).optional().describe("Bug reports only. What the user expected to happen."),
    actualResult: z.string().max(10000).optional().describe("Bug reports only. What happened instead."),
    pageUrl: z.string().max(2048).optional().describe("The Local Falcon page where this happened, if any."),
    placeId: z.string().max(255).optional().describe("Place ID of a related location, if any."),
    reportKey: z.string().max(64).optional().describe("Key of a related report, if any."),
    appVersion: z.string().max(255).optional().describe("Version of the app or integration in use. Defaults to this MCP server's version."),
    browser: z.string().max(255).optional().describe("The browser in use, if relevant."),
    os: z.string().max(255).optional().describe("The operating system in use, if relevant."),
    screenshotFiles: z.array(feedbackFileSchema).max(MAX_SCREENSHOTS).optional().describe("Image files the user uploaded in the chat, each { download_url, file_id }. ChatGPT fills this in automatically from uploaded images."),
    screenshotsBase64: z.array(z.string().min(1)).max(MAX_SCREENSHOTS).optional().describe("Screenshots as base64 strings, optionally with a 'data:image/png;base64,' prefix."),
  };
  if (options.localFiles) {
    submitFeedbackShape.screenshotPaths = z.array(z.string().min(1)).max(MAX_SCREENSHOTS).optional().describe("Paths to image files on the user's computer, e.g. 'C:/Users/me/Desktop/bug.png' or '~/Desktop/bug.png'. The server reads and attaches them.");
  }

  // How the user can actually hand over an image differs by client, so the
  // screenshot request is worded for the route this session supports.
  const FEEDBACK_SCREENSHOT_HOW = profile === "chatgpt"
    ? "Ask them to upload the images in this chat. Uploaded images arrive in screenshotFiles."
    : options.localFiles
      ? "Ask for the path to each image file on their computer (e.g. '~/Desktop/bug.png') and pass the paths in screenshotPaths. The server reads and attaches the files."
      : "This connection can attach only base64 image data (screenshotsBase64). If the user shares an image you can't pass on as base64, describe what it shows in the message and tell the user it wasn't attached.";

  registerTool(
    "submitLocalFalconFeedback",
    "Sends feedback, a bug report or a feature request to the Local Falcon team, who are notified by email. Use this ONLY when the user asks to report a bug, request a feature or send feedback about Local Falcon. Never file one on your own initiative, for example because a tool call failed.\n\n" +
    `ALWAYS ASK FOR SCREENSHOTS FIRST. Before submitting, ask the user whether they have screenshots to attach. Screenshots are optional but they help the team a lot, especially for bugs. ${FEEDBACK_SCREENSHOT_HOW} Up to ${MAX_SCREENSHOTS} images (PNG, JPEG, GIF or WEBP, up to 8 MB each). If the user has none or declines, submit without them; ask only once.\n\n` +
    "Then draft the subject and message from what the user said, show them with any screenshots to be attached, and submit once the user is happy with it. For bugs, fill in severity, stepsToReproduce, expectedResult and actualResult where known. Each account can submit 20 times per hour. Returns a feedback_key; use getLocalFalconFeedback with it to check the submission's status later.",
    submitFeedbackShape,
    { title: "Submit Feedback", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async (args: Record<string, any>, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }

      let screenshots: string[];
      try {
        screenshots = await resolveFeedbackScreenshots(
          { files: args.screenshotFiles, base64: args.screenshotsBase64, paths: args.screenshotPaths },
          { localFiles: options.localFiles === true },
        );
      } catch (error) {
        return textError(`Feedback was not sent. ${(error as Error).message}`);
      }

      // The API ignores bug-only fields on other types; drop them so the
      // record matches what was asked for.
      const isBug = args.type === "bug";
      const resp = await submitLocalFalconFeedback(apiKey, {
        type: args.type,
        message: args.message,
        subject: args.subject,
        category: args.category,
        severity: isBug ? args.severity : undefined,
        steps_to_reproduce: isBug ? args.stepsToReproduce : undefined,
        expected_result: isBug ? args.expectedResult : undefined,
        actual_result: isBug ? args.actualResult : undefined,
        page_url: args.pageUrl,
        place_id: args.placeId,
        report_key: args.reportKey,
        meta: {
          app_version: args.appVersion || `@local-falcon/mcp ${VERSION}`,
          browser: args.browser,
          os: args.os,
        },
        screenshots_base64: screenshots,
      });
      // `parameters` echoes the whole message back (up to 10k characters).
      const { parameters: _echo, ...result } = resp ?? {};
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
    { "openai/fileParams": ["screenshotFiles"] },
  );

  registerTool(
    "listLocalFalconFeedback",
    "Lists the feedback, bug reports and feature requests this Local Falcon account has submitted, newest first, with each one's current status: new (not yet reviewed), triaged (reviewed and queued), in_progress, resolved (fixed or delivered), closed (closed without further action) or wont_fix. Message text and screenshots are left out; use getLocalFalconFeedback for a submission's full details.",
    {
      type: z.enum(FEEDBACK_TYPES).optional().describe("Only return submissions of this type."),
      status: z.enum(FEEDBACK_STATUSES).optional().describe("Only return submissions with this status."),
      limit: z.coerce.number().int().min(1).max(100).optional().describe("Results per page, from 1 to 100. Defaults to 10."),
      nextToken: z.string().optional().describe("Pagination token from a previous response's next_token."),
    },
    { title: "List Feedback Submissions", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ type, status, limit, nextToken }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await listLocalFalconFeedback(apiKey, handleNullOrUndefined(type), handleNullOrUndefined(status), limit?.toString() ?? DEFAULT_LIMIT, handleNullOrUndefined(nextToken));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "getLocalFalconFeedback",
    "Retrieves one of this account's feedback submissions in full: message, bug details, current status, and screenshots. Screenshot URLs stop working 15 minutes after this call, so call it again for fresh links. Only submissions made by this account can be read.",
    {
      feedbackKey: z.string().min(1).max(64).regex(/^[A-Za-z0-9]+$/, "feedbackKey must be the alphanumeric feedback_key returned when the submission was made").describe("The feedback_key returned by submitLocalFalconFeedback or listLocalFalconFeedback."),
    },
    { title: "Get Feedback Submission", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ feedbackKey }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) {
        return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      }
      const resp = await getLocalFalconFeedback(apiKey, feedbackKey);
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );


  // ══════════════════════════════════════════════════════════════════════════
  // Manage Google Business Profile — reads
  // ══════════════════════════════════════════════════════════════════════════
  // These act on the LIVE Google profile, not Local Falcon report data, and
  // only work for locations connected to a Google account. Use
  // listAllLocalFalconLocations with gbpLinked to find eligible place_ids.

  const GBP_PLACE_ID = "Place ID of a Google-connected location. Only works for locations linked to a Google account in your Local Falcon account.";

  registerTool(
    "getLocalFalconGbpProfile",
    "Retrieves the live Google Business Profile for a connected location as Local Falcon holds it: name, address, phone, categories, hours, website and open status. Reads from Google at request time, so it reflects the profile right now rather than the last scan. NOTE: this endpoint returns Google's own resource, so its field names are camelCase, unlike the snake_case used by other Local Falcon endpoints. Only works for OAuth-connected locations.",
    { placeId: z.string().describe(GBP_PLACE_ID) },
    { title: "Get GBP Profile", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    async ({ placeId }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await getGbpLocation(apiKey, placeId);
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "getLocalFalconGbpGoogleUpdates",
    "Retrieves Google's own pending version of a business profile, for comparing against the current profile to spot Google-suggested edits that have not been applied. Use this to detect unwanted or automatic Google changes. Returns camelCase field names (Google's resource, passed through unchanged).",
    {
      placeId: z.string().describe(GBP_PLACE_ID),
      fieldsMask: z.string().nullish().describe("Comma-separated Google field names to compare (e.g. 'title,phoneNumbers,regularHours'). Omit to compare the default set."),
    },
    { title: "Get GBP Google Updates", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ placeId, fieldsMask }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await getGbpGoogleUpdated(apiKey, placeId, handleNullOrUndefined(fieldsMask));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "getLocalFalconGbpVerificationStatus",
    "Retrieves the Google verification state of a connected business profile. Unverified or suspended profiles rank poorly or not at all, so check this first when a location has unexpectedly high ARP or has disappeared from results.",
    { placeId: z.string().describe(GBP_PLACE_ID) },
    { title: "Get GBP Verification Status", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ placeId }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await getGbpVerification(apiKey, placeId);
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "getLocalFalconGbpAttributes",
    "Retrieves the attributes currently set on a connected business profile (e.g. wheelchair accessible, outdoor seating, women-owned). Use getLocalFalconGbpAvailableAttributes to see which attributes the profile's category permits before changing them.",
    { placeId: z.string().describe(GBP_PLACE_ID) },
    { title: "Get GBP Attributes", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    async ({ placeId }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await getGbpAttributes(apiKey, placeId);
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "listLocalFalconGbpServices",
    "Lists the services listed on a connected business profile, with descriptions and prices. Services influence which queries a profile surfaces for, so review these when diagnosing weak keyword coverage.",
    { placeId: z.string().describe(GBP_PLACE_ID) },
    { title: "List GBP Services", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    async ({ placeId }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await listGbpServices(apiKey, placeId);
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "getLocalFalconGbpPerformanceMetrics",
    "Retrieves Google's own performance metrics for a connected profile: impressions, calls, website clicks, direction requests and similar, per day. This is Google-reported engagement data, distinct from Local Falcon scan rankings (ARP/ATRP/SoLV) — use it to connect visibility changes to real customer actions.",
    {
      placeId: z.string().describe(GBP_PLACE_ID),
      metrics: z.string().nullish().describe("Comma-separated metric names to return. Omit for every available metric."),
      startDate: z.string().nullish().describe("First day to report, YYYY-MM-DD."),
      endDate: z.string().nullish().describe("Last day to report, YYYY-MM-DD."),
    },
    { title: "Get GBP Performance Metrics", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ placeId, metrics, startDate, endDate }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await getGbpMetrics(apiKey, placeId, handleNullOrUndefined(metrics), handleNullOrUndefined(startDate), handleNullOrUndefined(endDate));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "listLocalFalconGbpPosts",
    "Lists Google Business Profile posts (updates, events, offers, alerts) for a connected location. Pass postId to fetch a single post.",
    {
      placeId: z.string().describe(GBP_PLACE_ID),
      postId: z.string().nullish().describe("Retrieve one post instead of a list."),
      limit: z.number().int().min(1).max(100).nullish().describe("Results per page, 1-100. Omit for the API default."),
      nextToken: z.string().nullish().describe("Page token from a previous response."),
    },
    { title: "List GBP Posts", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    async ({ placeId, postId, limit, nextToken }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await listGbpPosts(apiKey, placeId, handleNullOrUndefined(postId), limit ?? undefined, handleNullOrUndefined(nextToken));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "listLocalFalconGbpMedia",
    "Lists photos and videos the business has uploaded to its connected Google Business Profile. Filter by category (e.g. INTERIOR, EXTERIOR, LOGO, COVER) or pass mediaId for a single item. For photos uploaded by customers, use listLocalFalconGbpCustomerMedia instead.",
    {
      placeId: z.string().describe(GBP_PLACE_ID),
      mediaId: z.string().nullish().describe("Retrieve one media item instead of a list."),
      category: z.string().nullish().describe("Filter by category, e.g. INTERIOR, EXTERIOR, LOGO, COVER, FOOD_AND_DRINK."),
      limit: z.number().int().min(1).max(100).nullish().describe("Results per page, 1-100. Omit for the API default."),
      nextToken: z.string().nullish().describe("Page token from a previous response."),
    },
    { title: "List GBP Media", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    async ({ placeId, mediaId, category, limit, nextToken }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await listGbpMedia(apiKey, placeId, handleNullOrUndefined(mediaId), handleNullOrUndefined(category), limit ?? undefined, handleNullOrUndefined(nextToken));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "listLocalFalconGbpCustomerMedia",
    "Lists photos and videos uploaded by CUSTOMERS to a connected Google Business Profile, as opposed to the owner's own uploads. Customer media cannot be deleted through the API — only reported to Google directly.",
    {
      placeId: z.string().describe(GBP_PLACE_ID),
      mediaId: z.string().nullish().describe("Retrieve one item instead of a list."),
      limit: z.number().int().min(1).max(100).nullish().describe("Results per page, 1-100. Omit for the API default."),
      nextToken: z.string().nullish().describe("Page token from a previous response."),
    },
    { title: "List GBP Customer Media", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    async ({ placeId, mediaId, limit, nextToken }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await listGbpCustomerMedia(apiKey, placeId, handleNullOrUndefined(mediaId), limit ?? undefined, handleNullOrUndefined(nextToken));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "listLocalFalconGbpReviews",
    "Lists Google reviews for one or more connected locations, including any owner replies. Set unanswered to true to find reviews still needing a response, or filter by star rating. Distinct from the Reviews Analysis report tools, which return Local Falcon's AI analysis rather than the live review list.",
    {
      placeId: z.string().describe(GBP_PLACE_ID + " Up to 10 comma-separated Place IDs may be supplied."),
      reviewId: z.string().nullish().describe("Retrieve a single review by ID. When supplied, all other filters and pagination are ignored."),
      limit: z.number().int().min(1).max(100).nullish().describe("Page size: reviews to return per location in this call, 1 to 50 (default 20). This is not a limit on how many reviews can be read: when more exist, the reply includes next_token; pass it as nextToken for the next page. A value above 50 returns 50."),
      unanswered: z.boolean().nullish().describe("Only return reviews that do not yet have a reply."),
      rating: z.string().nullish().describe("Comma-separated star ratings to include, 1-5. For example '1,2' returns only one and two star reviews."),
      nextToken: z.string().nullish().describe("Page token from a previous response."),
    },
    { title: "List GBP Reviews", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    async ({ placeId, reviewId, limit, unanswered, rating, nextToken }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await listGbpReviews(apiKey, placeId, handleNullOrUndefined(reviewId), limit ?? undefined, unanswered ?? undefined, handleNullOrUndefined(rating), handleNullOrUndefined(nextToken));
      // A page holds at most 50 reviews per location: say so when more exist.
      return { content: [{ type: "text", text: JSON.stringify(withReviewPaging(resp, limit ?? undefined), null, 2) }] };
    }
  );

  registerTool(
    "listLocalFalconGbpActionLinks",
    "Lists the action links (booking, ordering, appointment buttons) on a connected business profile. Use getLocalFalconGbpAvailableActionTypes to see which link types the profile supports.",
    {
      placeId: z.string().describe(GBP_PLACE_ID),
      linkId: z.string().nullish().describe("Retrieve one link instead of a list."),
      limit: z.number().int().min(1).max(100).nullish().describe("Results per page, 1-100. Omit for the API default."),
      nextToken: z.string().nullish().describe("Page token from a previous response."),
    },
    { title: "List GBP Action Links", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    async ({ placeId, linkId, limit, nextToken }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await listGbpLinks(apiKey, placeId, handleNullOrUndefined(linkId), limit ?? undefined, handleNullOrUndefined(nextToken));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "searchLocalFalconGbpCategories",
    "Searches Google's business category taxonomy, returning the gcid: identifiers needed when changing a profile's primary or additional categories. Primary category is one of the strongest local ranking factors, so verify the exact gcid here before calling updateLocalFalconGbpProfile.",
    {
      placeId: z.string().describe(GBP_PLACE_ID + " Determines which Google account the lookup runs against."),
      query: z.string().nullish().describe("Text to search categories for, e.g. 'plumber'."),
      regionCode: z.string().nullish().describe("Two-letter country code. Defaults to the location's country."),
      language: z.string().nullish().describe("Language code. Defaults to 'en'."),
      names: z.string().nullish().describe("Comma-separated category names to look up directly, e.g. 'gcid:plumber'."),
      limit: z.number().int().min(1).max(100).nullish().describe("Results per page, 1-100."),
      nextToken: z.string().nullish().describe("Page token from a previous response."),
    },
    { title: "Search GBP Categories", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ placeId, query, regionCode, language, names, limit, nextToken }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await listGbpCategories(apiKey, placeId, handleNullOrUndefined(query), handleNullOrUndefined(regionCode), handleNullOrUndefined(language), handleNullOrUndefined(names), limit ?? undefined, handleNullOrUndefined(nextToken));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "searchLocalFalconGbpChains",
    "Searches Google's business chain directory (e.g. franchise brands) for the chain identifier used when associating a profile with a chain.",
    {
      placeId: z.string().describe(GBP_PLACE_ID + " Determines which Google account the lookup runs against."),
      query: z.string().nullish().describe("Chain name to search for."),
      chainId: z.string().nullish().describe("Retrieve a single chain instead of searching."),
      limit: z.number().int().min(1).max(100).nullish().describe("Results per page, 1-100."),
    },
    { title: "Search GBP Chains", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    async ({ placeId, query, chainId, limit }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await listGbpChains(apiKey, placeId, handleNullOrUndefined(query), handleNullOrUndefined(chainId), limit ?? undefined);
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "getLocalFalconGbpAvailableAttributes",
    "Lists the attributes Google permits for a business category, with their expected value types. Call this before updateLocalFalconGbpProfile with action 'attributes' — setting an attribute the category does not support will be rejected by Google.",
    {
      placeId: z.string().describe(GBP_PLACE_ID + " Determines which Google account the lookup runs against."),
      category: z.string().nullish().describe("Category name including prefix, e.g. 'gcid:plumber'. Omit to use the profile's own category."),
      regionCode: z.string().nullish().describe("Two-letter country code. Defaults to the location's country."),
      language: z.string().nullish().describe("Language code. Defaults to 'en'."),
      showAll: z.boolean().nullish().describe("Return every attribute rather than only those valid for the category."),
      limit: z.number().int().min(1).max(100).nullish().describe("Results per page, 1-100."),
      nextToken: z.string().nullish().describe("Page token from a previous response."),
    },
    { title: "Get GBP Available Attributes", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ placeId, category, regionCode, language, showAll, limit, nextToken }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await listGbpAttributeMetadata(apiKey, placeId, handleNullOrUndefined(category), handleNullOrUndefined(regionCode), handleNullOrUndefined(language), showAll ?? undefined, limit ?? undefined, handleNullOrUndefined(nextToken));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "getLocalFalconGbpAvailableActionTypes",
    "Lists the action link types (e.g. APPOINTMENT, FOOD_ORDERING, DINING_RESERVATION) available for a connected profile. Use the returned type when adding a link via manageLocalFalconGbpActionLinks.",
    {
      placeId: z.string().describe(GBP_PLACE_ID + " Determines which Google account the lookup runs against."),
      language: z.string().nullish().describe("Language code. Defaults to 'en'."),
      limit: z.number().int().min(1).max(100).nullish().describe("Results per page, 1-100."),
      nextToken: z.string().nullish().describe("Page token from a previous response."),
    },
    { title: "Get GBP Available Action Types", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async ({ placeId, language, limit, nextToken }, ctx) => {
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      const resp = await listGbpActionTypes(apiKey, placeId, handleNullOrUndefined(language), limit ?? undefined, handleNullOrUndefined(nextToken));
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );


  // ══════════════════════════════════════════════════════════════════════════
  // Manage Google Business Profile — writes (action-driven)
  // ══════════════════════════════════════════════════════════════════════════
  // Mutations are grouped one tool per resource with an `action` discriminator,
  // to keep the tool list manageable. Because each group can delete, all are
  // annotated destructiveHint: true so clients confirm before executing —
  // create/update through these tools is itself reversible, but the annotation
  // is per-tool and must reflect the most dangerous action available.
  //
  // The API requires a literal confirmation token on its destructive calls
  // (DELETE_POST, REPLACE_SERVICES, ...). localfalcon.ts still supplies those
  // tokens — they are a wire-format detail, and asking the model for them would
  // let a delete be half-specified. The safeguard they were meant to provide is
  // instead enforced here, for the seven gated operations, by gbpConfirmation.ts:
  // an elicitation dialog when the client supports elicitation.form, otherwise a
  // preview → argument-bound, single-use confirmationToken round trip (also the
  // fallback when a dialog goes unanswered: no answer is never approval). A client
  // that cannot send the token confirms by repeating the identical call. The gate
  // runs before the client-layer call, so a declined or missing approval never
  // reaches the API.

  const GBP_CONFIRMATION_TOKEN = z.string().nullish().describe("Only for approval-gated actions (delete, replace, CLOSED_PERMANENTLY, attributes). Omit on the first call. If that call returns confirmation_required, show its summary to the user and, only after they explicitly approve, call again with identical arguments plus this token. Never invent one.");
  const GBP_APPROVAL_NOTE = "requires the user's approval: the server either shows the user an approval dialog, or returns confirmation_required with a confirmationToken — show that preview to the user and call again with identical arguments plus the token only after they explicitly approve";

  registerTool(
    "manageLocalFalconGbpPosts",
    `Creates, updates or deletes a post on a connected Google Business Profile. WRITES LIVE TO GOOGLE — act only on the user's explicit instruction. action='create' needs summary (and event/offer when topicType is EVENT/OFFER); action='update' needs postId; action='delete' needs postId, permanently removes the post and ${GBP_APPROVAL_NOTE}. Use listLocalFalconGbpPosts to find postId values.`,
    {
      action: z.enum(["create", "update", "delete"]).describe("Operation to perform."),
      placeId: z.string().describe(GBP_PLACE_ID),
      postId: z.string().nullish().describe("The post to act on. Required for 'update' and 'delete'."),
      summary: z.string().max(1500).nullish().describe("Post text, up to 1500 characters."),
      topicType: z.enum(["STANDARD", "EVENT", "OFFER", "ALERT"]).nullish().describe("Post type, 'create' only. Defaults to STANDARD. EVENT requires event; OFFER requires both event and offer."),
      callToAction: z.object({
        action_type: z.string().describe("Button type, e.g. BOOK, ORDER, LEARN_MORE, SIGN_UP, CALL."),
        url: z.string().nullish().describe("Destination URL. Not used for CALL."),
      }).nullish().describe("Optional button on the post."),
      media: z.array(z.object({
        media_format: z.enum(["PHOTO", "VIDEO"]).describe("Media type."),
        source_url: z.string().describe("Public URL Google can fetch the file from."),
      })).nullish().describe("Media items. On 'update' this replaces every existing media item on the post."),
      event: z.record(z.any()).nullish().describe("Event details. Required when topicType is EVENT or OFFER. Fields: title (required), start_date and end_date (required, YYYY-MM-DD), start_time and end_time (optional, HH:MM)."),
      offer: z.record(z.any()).nullish().describe("Offer details. Required when topicType is OFFER, together with event. Give at least one of coupon_code, redeem_online_url, terms_conditions."),
      language: z.string().nullish().describe("Language code, 'create' only. Defaults to 'en'."),
      replace: z.string().nullish().describe("Comma-separated field names to write wholesale rather than merge, 'update' only."),
      confirmationToken: GBP_CONFIRMATION_TOKEN,
    },
    { title: "Manage GBP Posts", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async (args, ctx) => {
      const { action, placeId, postId, summary, topicType, callToAction, media, event, offer, language, replace } = args;
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      if ((action === "update" || action === "delete") && !postId) {
        return { content: [{ type: "text", text: `postId is required for action '${action}'. Use listLocalFalconGbpPosts to find it.` }] };
      }
      let resp;
      if (action === "create") {
        resp = await createGbpPost(apiKey, placeId, {
          summary: summary ?? undefined,
          topicType: topicType ?? undefined,
          callToAction: callToAction ?? undefined,
          media: media ?? undefined,
          event: event ?? undefined,
          offer: offer ?? undefined,
          language: language ?? undefined,
        });
        resp = withAiVisibilityNudge(apiKey, resp);
      } else if (action === "update") {
        resp = await updateGbpPost(apiKey, placeId, postId as string, {
          summary: summary ?? undefined,
          callToAction: callToAction ?? undefined,
          media: media ?? undefined,
          event: event ?? undefined,
          offer: offer ?? undefined,
          replace: replace ?? undefined,
        });
      } else {
        const gate = await gbpGate.confirm({ tool: "manageLocalFalconGbpPosts", operation: "DELETE_POST", args, apiKey, signal: ctx.signal });
        if (!gate.approved) return gate.result;
        resp = await deleteGbpPost(apiKey, placeId, postId as string);
      }
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "manageLocalFalconGbpMedia",
    `Adds, recategorises or deletes owner media on a connected Google Business Profile. WRITES LIVE TO GOOGLE — act only on the user's explicit instruction. action='create' needs mediaFormat, sourceUrl and category; action='update' needs mediaId and category (and cannot set COVER or PROFILE); action='delete' needs mediaId, permanently removes the item and ${GBP_APPROVAL_NOTE}. Customer-uploaded media cannot be modified — see listLocalFalconGbpCustomerMedia.`,
    {
      action: z.enum(["create", "update", "delete"]).describe("Operation to perform."),
      placeId: z.string().describe(GBP_PLACE_ID),
      mediaId: z.string().nullish().describe("The media item to act on. Required for 'update' and 'delete'."),
      mediaFormat: z.enum(["PHOTO", "VIDEO"]).nullish().describe("Media type. Required for 'create'."),
      sourceUrl: z.string().nullish().describe("Public URL Google can fetch the file from. Required for 'create'."),
      category: z.string().nullish().describe("Category, e.g. INTERIOR, EXTERIOR, LOGO, COVER, FOOD_AND_DRINK. Required for 'create' and 'update'. COVER and PROFILE are not valid for 'update'."),
      description: z.string().nullish().describe("Optional description, 'create' only. Cannot be changed afterwards."),
      confirmationToken: GBP_CONFIRMATION_TOKEN,
    },
    { title: "Manage GBP Media", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async (args, ctx) => {
      const { action, placeId, mediaId, mediaFormat, sourceUrl, category, description } = args;
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      if ((action === "update" || action === "delete") && !mediaId) {
        return { content: [{ type: "text", text: `mediaId is required for action '${action}'. Use listLocalFalconGbpMedia to find it.` }] };
      }
      let resp;
      if (action === "create") {
        if (!mediaFormat || !sourceUrl || !category) {
          return { content: [{ type: "text", text: "mediaFormat, sourceUrl and category are all required for action 'create'." }] };
        }
        resp = await createGbpMedia(apiKey, placeId, mediaFormat, sourceUrl, category, handleNullOrUndefined(description));
      } else if (action === "update") {
        if (!category) {
          return { content: [{ type: "text", text: "category is required for action 'update'." }] };
        }
        resp = await updateGbpMedia(apiKey, placeId, mediaId as string, category);
      } else {
        const gate = await gbpGate.confirm({ tool: "manageLocalFalconGbpMedia", operation: "DELETE_MEDIA", args, apiKey, signal: ctx.signal });
        if (!gate.approved) return gate.result;
        resp = await deleteGbpMedia(apiKey, placeId, mediaId as string);
      }
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "manageLocalFalconGbpReviewReplies",
    `Publishes or deletes owner replies to Google reviews on connected locations. WRITES LIVE TO GOOGLE and replies are publicly visible — always confirm the exact wording with the user first. action='reply' either replies to one review (reviewId + reply) or to up to 50 at once (replies array); action='delete' removes an existing reply from reviewId and ${GBP_APPROVAL_NOTE}. Use listLocalFalconGbpReviews with unanswered=true to find reviews needing a response.`,
    {
      action: z.enum(["reply", "delete"]).describe("Operation to perform."),
      placeId: z.string().nullish().describe(GBP_PLACE_ID + " Required unless using the batch 'replies' array."),
      reviewId: z.string().nullish().describe("The review to act on. Required unless using the batch 'replies' array."),
      reply: z.string().nullish().describe("Reply text to publish, for action 'reply'."),
      replies: z.array(z.object({
        place_id: z.string().describe("Place ID of the connected location."),
        review_id: z.string().describe("Review to reply to."),
        reply: z.string().describe("Reply text."),
      })).max(50).nullish().describe("Batch of up to 50 replies, used instead of placeId/reviewId/reply."),
      confirmationToken: GBP_CONFIRMATION_TOKEN,
    },
    { title: "Manage GBP Review Replies", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async (args, ctx) => {
      const { action, placeId, reviewId, reply, replies } = args;
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      let resp;
      if (action === "reply") {
        const batch = replies ?? undefined;
        if (!batch && !(placeId && reviewId && reply)) {
          return { content: [{ type: "text", text: "Provide either the 'replies' batch array, or all of placeId, reviewId and reply." }] };
        }
        resp = await replyToGbpReviews(apiKey, {
          placeId: placeId ?? undefined,
          reviewId: reviewId ?? undefined,
          reply: reply ?? undefined,
          replies: batch,
        });
        // HTTP 200 and success:true even when replies were refused: read the counts.
        const outcome = replyOutcomeResult(resp);
        return outcome.isError ? outcome : replyOutcomeResult(withAiVisibilityNudge(apiKey, resp));
      } else {
        if (!placeId || !reviewId) {
          return { content: [{ type: "text", text: "placeId and reviewId are both required for action 'delete'." }] };
        }
        const gate = await gbpGate.confirm({ tool: "manageLocalFalconGbpReviewReplies", operation: "DELETE_REPLY", args, apiKey, signal: ctx.signal });
        if (!gate.approved) return gate.result;
        resp = await deleteGbpReviewReply(apiKey, placeId, reviewId);
      }
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "manageLocalFalconGbpActionLinks",
    `Adds, updates or removes action links (booking, ordering, appointment buttons) on a connected Google Business Profile. WRITES LIVE TO GOOGLE — act only on the user's explicit instruction. action='create' needs actionType; action='update' and action='delete' need linkId; action='delete' removes the link and ${GBP_APPROVAL_NOTE}. Call getLocalFalconGbpAvailableActionTypes first to get a valid actionType, and listLocalFalconGbpActionLinks for linkId values.`,
    {
      action: z.enum(["create", "update", "delete"]).describe("Operation to perform."),
      placeId: z.string().describe(GBP_PLACE_ID),
      linkId: z.string().nullish().describe("The link to act on. Required for 'update' and 'delete'."),
      actionType: z.string().nullish().describe("Action type, e.g. APPOINTMENT or FOOD_ORDERING. Required for 'create'. Use getLocalFalconGbpAvailableActionTypes to list valid values."),
      uri: z.string().nullish().describe("Destination URL for the button."),
      isPreferred: z.boolean().nullish().describe("Whether this is the preferred link for its type."),
      confirmationToken: GBP_CONFIRMATION_TOKEN,
    },
    { title: "Manage GBP Action Links", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async (args, ctx) => {
      const { action, placeId, linkId, actionType, uri, isPreferred } = args;
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      if ((action === "update" || action === "delete") && !linkId) {
        return { content: [{ type: "text", text: `linkId is required for action '${action}'. Use listLocalFalconGbpActionLinks to find it.` }] };
      }
      let resp;
      if (action === "create") {
        if (!actionType) {
          return { content: [{ type: "text", text: "actionType is required for action 'create'. Use getLocalFalconGbpAvailableActionTypes to list valid values." }] };
        }
        resp = await createGbpLink(apiKey, placeId, actionType, handleNullOrUndefined(uri), isPreferred ?? undefined);
      } else if (action === "update") {
        resp = await updateGbpLink(apiKey, placeId, linkId as string, handleNullOrUndefined(uri), isPreferred ?? undefined);
      } else {
        const gate = await gbpGate.confirm({ tool: "manageLocalFalconGbpActionLinks", operation: "DELETE_LINK", args, apiKey, signal: ctx.signal });
        if (!gate.approved) return gate.result;
        resp = await deleteGbpLink(apiKey, placeId, linkId as string);
      }
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "manageLocalFalconGbpServices",
    `Adds, removes or wholesale-replaces the services on a connected Google Business Profile. WRITES LIVE TO GOOGLE — act only on the user's explicit instruction. action='add' appends services; action='remove' deletes the named services; action='replace' overwrites the ENTIRE service list, so anything omitted is removed — read listLocalFalconGbpServices first, only use 'replace' when the user explicitly wants a full rewrite, and note that 'replace' ${GBP_APPROVAL_NOTE}.`,
    {
      action: z.enum(["add", "remove", "replace"]).describe("Operation to perform. 'replace' overwrites the whole list."),
      placeId: z.string().describe(GBP_PLACE_ID),
      services: z.array(z.object({
        name: z.string().nullish().describe("Free-text service name. Provide this or service_type_id."),
        service_type_id: z.string().nullish().describe("Google service type ID. Provide this or name."),
        description: z.string().nullish().describe("Optional service description."),
        price: z.record(z.any()).nullish().describe("Optional price object."),
      })).nullish().describe("Services for 'add' and 'replace'. For 'replace' this must be the complete desired list."),
      names: z.array(z.string()).nullish().describe("Service names to remove, for action 'remove'."),
      confirmationToken: GBP_CONFIRMATION_TOKEN,
    },
    { title: "Manage GBP Services", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async (args, ctx) => {
      const { action, placeId, services, names } = args;
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      let resp;
      if (action === "remove") {
        if (!names || names.length === 0) {
          return { content: [{ type: "text", text: "names must list at least one service for action 'remove'." }] };
        }
        resp = await removeGbpServices(apiKey, placeId, names);
      } else {
        if (!services || services.length === 0) {
          return { content: [{ type: "text", text: `services must list at least one service for action '${action}'.` }] };
        }
        const payload = services.map((svc) => ({
          name: svc.name ?? undefined,
          service_type_id: svc.service_type_id ?? undefined,
          description: svc.description ?? undefined,
          price: svc.price ?? undefined,
        }));
        if (action === "replace") {
          const gate = await gbpGate.confirm({ tool: "manageLocalFalconGbpServices", operation: "REPLACE_SERVICES", args, apiKey, signal: ctx.signal });
          if (!gate.approved) return gate.result;
        }
        resp = action === "add"
          ? await addGbpServices(apiKey, placeId, payload)
          : await replaceGbpServices(apiKey, placeId, payload);
      }
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  registerTool(
    "updateLocalFalconGbpProfile",
    `Updates the core details of a connected Google Business Profile. WRITES LIVE TO GOOGLE — act only on the user's explicit instruction. action='details' edits fields such as title, phone, website or categories (verify category gcid values with searchLocalFalconGbpCategories); action='hours' sets regular or special opening hours; action='status' sets OPEN, CLOSED_TEMPORARILY or CLOSED_PERMANENTLY; action='attributes' sets profile attributes (check permitted ones with getLocalFalconGbpAvailableAttributes). CLOSED_PERMANENTLY is effectively irreversible on Google — never set it without explicit user instruction. Attributes set through the API currently cannot be removed through the API. Setting CLOSED_PERMANENTLY or attributes ${GBP_APPROVAL_NOTE}.`,
    {
      action: z.enum(["details", "hours", "status", "attributes"]).describe("Which part of the profile to update."),
      placeId: z.string().describe(GBP_PLACE_ID),
      updates: z.record(z.any()).nullish().describe("For action 'details': fields to update, keyed by Google field name (e.g. title, phoneNumbers, websiteUri, categories)."),
      regular: z.array(z.object({
        open_day: z.string().describe("Day the period opens, e.g. MONDAY."),
        open_time: z.string().describe("Opening time, HH:MM 24-hour."),
        close_day: z.string().describe("Day the period closes, e.g. MONDAY."),
        close_time: z.string().describe("Closing time, HH:MM 24-hour."),
      })).nullish().describe("For action 'hours': regular weekly opening periods."),
      special: z.array(z.record(z.any())).nullish().describe("For action 'hours': special/holiday hour periods, each keyed by date."),
      status: z.enum(["OPEN", "CLOSED_TEMPORARILY", "CLOSED_PERMANENTLY"]).nullish().describe("For action 'status'. CLOSED_PERMANENTLY is effectively irreversible."),
      openingDate: z.string().nullish().describe("For action 'status': optional opening date, YYYY-MM-DD."),
      attributes: z.array(z.object({
        name: z.string().describe("Attribute name, e.g. has_wifi."),
        values: z.array(z.any()).nullish().describe("Values to set."),
        set_values: z.array(z.any()).nullish().describe("Values to enable."),
        unset_values: z.array(z.any()).nullish().describe("Values to disable."),
        uris: z.array(z.string()).nullish().describe("URL values, for URL-typed attributes."),
      })).nullish().describe("For action 'attributes': attributes to set."),
      clear: z.string().nullish().describe("Comma-separated field names to clear. For 'hours' use 'regular' and/or 'special'."),
      replace: z.string().nullish().describe("Comma-separated field names to write wholesale rather than merge. For 'hours' use 'regular' and/or 'special'."),
      confirmationToken: GBP_CONFIRMATION_TOKEN,
    },
    { title: "Update GBP Profile", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async (args, ctx) => {
      const { action, placeId, updates, regular, special, status, openingDate, attributes, clear, replace } = args;
      const apiKey = getApiKey(ctx);
      if (!apiKey) return { content: [{ type: "text", text: "Missing LOCAL_FALCON_API_KEY in environment variables or request headers" }] };
      let resp;
      if (action === "details") {
        if (!updates && !clear && !replace) {
          return { content: [{ type: "text", text: "Provide 'updates', 'clear' or 'replace' for action 'details'." }] };
        }
        // A cleared field is erased and a replaced one is overwritten wholesale.
        if (profileFieldWipe(args)) {
          const gate = await gbpGate.confirm({ tool: "updateLocalFalconGbpProfile", operation: "CLEAR_OR_REPLACE_FIELDS", args, apiKey, signal: ctx.signal });
          if (!gate.approved) return gate.result;
        }
        resp = await updateGbpLocation(apiKey, placeId, {
          updates: updates ?? undefined,
          clear: clear ?? undefined,
          replace: replace ?? undefined,
        });
      } else if (action === "hours") {
        if (!regular && !special && !clear) {
          return { content: [{ type: "text", text: "Provide 'regular', 'special' or 'clear' for action 'hours'." }] };
        }
        if (profileFieldWipe(args)) {
          const gate = await gbpGate.confirm({ tool: "updateLocalFalconGbpProfile", operation: "CLEAR_OR_REPLACE_FIELDS", args, apiKey, signal: ctx.signal });
          if (!gate.approved) return gate.result;
        }
        resp = await updateGbpHours(apiKey, placeId, {
          regular: regular ?? undefined,
          special: special ?? undefined,
          clear: clear ?? undefined,
          replace: replace ?? undefined,
        });
      } else if (action === "status") {
        if (!status) {
          return { content: [{ type: "text", text: "status is required for action 'status'." }] };
        }
        if (status === "CLOSED_PERMANENTLY") {
          const gate = await gbpGate.confirm({ tool: "updateLocalFalconGbpProfile", operation: "CLOSED_PERMANENTLY", args, apiKey, signal: ctx.signal });
          if (!gate.approved) return gate.result;
        }
        resp = await updateGbpStatus(apiKey, placeId, status, handleNullOrUndefined(openingDate));
      } else {
        if (!attributes || attributes.length === 0) {
          return { content: [{ type: "text", text: "attributes must list at least one attribute for action 'attributes'. Use getLocalFalconGbpAvailableAttributes to see permitted ones." }] };
        }
        const payload = attributes.map((attr) => ({
          name: attr.name,
          values: attr.values ?? undefined,
          set_values: attr.set_values ?? undefined,
          unset_values: attr.unset_values ?? undefined,
          uris: attr.uris ?? undefined,
        }));
        const gate = await gbpGate.confirm({ tool: "updateLocalFalconGbpProfile", operation: "SET_ATTRIBUTES", args, apiKey, signal: ctx.signal });
        if (!gate.approved) return gate.result;
        resp = await updateGbpAttributes(apiKey, placeId, payload);
      }
      return { content: [{ type: "text", text: JSON.stringify(resp, null, 2) }] };
    }
  );

  if (catalog) catalogTools(profile, catalog);

  return server;
};

/** What the recorder keeps about a registration (tools table and tool-list fingerprint). */
function catalogEntry(name: string, description: string, schema: z.ZodRawShape, annotations: ToolAnnotations, meta?: Record<string, unknown>): ToolCatalogEntry {
  return {
    name,
    title: annotations.title,
    description,
    readOnly: annotations.readOnlyHint,
    spendsCredits: meta?.spendsCredits === true,
    params: Object.entries(schema).map(([key, field]) => [key, (field as { description?: string })?.description]),
    meta,
  };
}
