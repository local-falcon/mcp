/**
 * Which AI app a user is connecting from, for Local Falcon's sign-up attribution.
 *
 * Local Falcon's own sign-in screen can't tell: most connector sign-ins arrive
 * with no Referer at all (mobile apps), and the OAuth client is always this
 * server. But this server sees the AI app's `redirect_uri`, already checked
 * against the allowlist in clientStore.ts, so its host is a reliable label.
 *
 * The label is sent to Local Falcon as `source_app` on the authorize redirect
 * (so a new account records it) and on the token request (so an existing
 * account that connects records it too). LF.app keeps an identical allowlist
 * (`signup_source_app()` in sources/init/global.php) and drops anything else,
 * so add a label there before sending a new one from here.
 */

import { platformForHost } from "../requestSource.js";

export const SOURCE_APPS = [
  "chatgpt",
  "claude",
  "meta_ai",
  "muse",
  "gemini",
  "gemini_enterprise",
  "perplexity",
  "copilot",
  "grok",
  "cursor",
  "vscode",
  "mistral",
  "stackmint",
  "viktor",
  "coxauto",
  "local",
  "localfalcon",
  "other",
] as const;

export type SourceApp = (typeof SOURCE_APPS)[number];

/**
 * Hosts that request-source attribution (requestSource.ts PLATFORMS) doesn't
 * know. Kept here rather than added to PLATFORMS so this change doesn't
 * relabel the `request_source` already stamped on API calls. Checked first,
 * suffix-matched: the host itself or any subdomain.
 */
const EXTRA_HOSTS: Array<{ app: SourceApp; hosts: string[] }> = [
  // Meta AI connects through agent.meta.ai (ADDITIONAL_TRUSTED_REDIRECT_* on Render).
  { app: "meta_ai", hosts: ["meta.ai"] },
  { app: "muse", hosts: ["muse.ai"] },
  // Gemini Enterprise (Vertex AI Search). Not the consumer gemini.google.com.
  { app: "gemini_enterprise", hosts: ["vertexaisearch.cloud.google.com"] },
  { app: "grok", hosts: ["x.ai", "grok.com"] },
  // Microsoft 365 Copilot redirects through Teams.
  { app: "copilot", hosts: ["copilotstudio.microsoft.com", "teams.microsoft.com"] },
  { app: "stackmint", hosts: ["stackmint.ai"] },
  { app: "viktor", hosts: ["viktor.com"] },
  { app: "coxauto", hosts: ["coxautoinc.com"] },
];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** PLATFORMS labels that are also source_app labels. */
const PLATFORM_APPS = new Set<string>([
  "chatgpt",
  "claude",
  "vscode",
  "cursor",
  "perplexity",
  "gemini",
  "copilot",
  "mistral",
  "localfalcon",
]);

function matches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Label for the AI app behind an OAuth `redirect_uri`. Desktop and local
 * clients (Claude Desktop, Claude Code, Cursor's local callback...) redirect
 * to loopback and are labelled `local`. Anything unknown is `other`, never
 * the raw host, because the value is stored on customer accounts.
 */
export function sourceAppForRedirectUri(uri: string | undefined): SourceApp {
  if (!uri) return "other";

  let host: string;
  try {
    host = new URL(uri).hostname.toLowerCase();
  } catch {
    return "other";
  }

  if (LOOPBACK_HOSTS.has(host)) return "local";

  for (const { app, hosts } of EXTRA_HOSTS) {
    if (hosts.some((h) => matches(host, h))) return app;
  }

  const platform = platformForHost(host);
  if (platform && PLATFORM_APPS.has(platform)) return platform as SourceApp;

  return "other";
}
