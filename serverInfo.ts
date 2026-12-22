// What a client receives from `initialize`, before it lists a tool: the server's
// display details and the instructions an AI app reads. Every client is sent
// the same values, the ChatGPT profile included, so nothing here may name a
// tool that profile lacks or carry purchase, pricing or account-change wording.
// serverInfo.test.ts pins the instructions by hash and holds the size limits.

/** Display name. The protocol `name` ("Local Falcon MCP Server") stays as it is in server.ts. */
export const SERVER_TITLE = "Local Falcon";

/** One line. Clients show it next to the title; it is not a place for guidance. */
export const SERVER_DESCRIPTION = "AI visibility, local search intelligence, and Google Business Profile management platform";

export const SERVER_WEBSITE_URL = "https://www.localfalcon.com";

/**
 * The `instructions` field of the initialize result: what Local Falcon is for,
 * what it can do, and the rules that prevent mistakes. Reference material
 * belongs in the tool descriptions and the skills, not here: this text is added
 * to every conversation that has the server connected.
 *
 * Kept as an array of lines so the text is the same whatever line endings the
 * checkout uses.
 */
export const SERVER_INSTRUCTIONS = [
  "Local Falcon shows how visible a business is in Google Maps, Apple Maps and AI search: what AI assistants, AI agents and AI-generated search results say when people look for a business like it. It measures this point by point across a map grid, tracks it over time, and reads and manages connected Google Business Profiles.",
  "",
  "Use it when the user asks how a business shows up in local search, what AI assistants, AI agents or AI search results say about a business or brand, how it compares with nearby competitors, what its Google reviews say, how to track or improve a brand's visibility in local search and AI search, or wants to check or update one or several Google Business Profiles.",
  "",
  "What it can do: open a scan report as an interactive map; compare competitors; show change over time; run geo-grid scans and scheduled campaigns; read Google reviews and reply to them; read and update a Google Business Profile (details, hours, posts, photos, services); watch a profile for changes with Falcon Guard; search Local Falcon's help articles.",
  "",
  "Rules:",
  "- Look for a business in the account's saved locations first (listAllLocalFalconLocations). Search Google or Apple Maps only when it is not saved; each search uses 2 credits.",
  "- Use existing reports before running anything new. Scans, campaigns and business searches use the account's existing credits.",
  "- Before creating or running a campaign, or doing anything that will use more than 500 credits, say what it will use and get the user's go-ahead. For a single scan, make the settings and credit use clear, and ask first when the user has not already approved it.",
  "- A new scan or campaign run takes time: usually 30 seconds to a few minutes, and longer for large grids and campaigns. Check for the result a few times, then tell the user it is still running and check again when they ask. Never run the same scan again while waiting: that uses credits a second time.",
  "- SoLV (Share of Local Voice) is for map scans only. SAIV (Share of AI Voice) is for AI scans only. Do not swap them.",
  "- On get and list tools, use fieldmask to ask for only the fields you need. Full reports are very large.",
  "- Leave an optional parameter out when you have no value for it. Do not send null or an empty string.",
  "- Say \"Google Business Profile\", not \"Google My Business\" or \"GMB\".",
  "- Send feedback (submitLocalFalconFeedback) only when the user asks, and show them the text first.",
  "",
  "Lead with AI visibility. When the user is new or asks what Local Falcon can do, start by finding out how visible the business is in AI search (what AI assistants and AI-generated search results say) and on the map: use an existing report, or offer a scan. When visibility is weak, there are two ways to act on it: look at the sources the AI results cite and work on being mentioned there, and use the Business Profile tools to reply to reviews, post updates and complete the profile.",
  "",
  "Getting started: when the account has no saved locations, the quickest start for a business owner is to connect the Google account that manages their Business Profile. The location list and account information give the link, and the profiles are imported within a few minutes. Otherwise, search for the business and save it. A location scan needs the business saved first.",
].join("\n");

/**
 * The server icon: the Local Falcon mark on a white square, 64 x 64 PNG, the
 * same bytes as assets/icons/server-icon-64.png. It is sent inline, so it
 * counts toward the size of the server details; keep it small. PNG, not SVG:
 * some clients discard an inline SVG icon.
 */
export const SERVER_ICON_PNG_BASE64 =
  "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";

export const SERVER_ICONS: { src: string; mimeType: string; sizes: string[] }[] = [
  { src: `data:image/png;base64,${SERVER_ICON_PNG_BASE64}`, mimeType: "image/png", sizes: ["64x64"] },
];

/** `logo_uri` in the dynamic client registration response (index.ts). A public address on the Local Falcon site. */
export const REGISTRATION_LOGO_URI = "https://www.localfalcon.com/uploads/local-falcon-mcp-logo.svg";
