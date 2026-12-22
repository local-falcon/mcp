/**
 * The link that connects another Google account to the user's Local Falcon
 * account, carried as response data on replies the server already sends:
 * account information, and the Knowledge Base article about connecting Google
 * accounts (in search results and when read).
 *
 * Deliberately data, not listing metadata: no tool name, description, schema,
 * server instruction or skill file changes.
 *
 * The link is an extra. A reply is complete without it, so nothing here may
 * fail or delay the reply it rides on: googleConnections never throws, and
 * any failure (the endpoint missing, an error, a timeout, a link that is not
 * Local Falcon's) means the reply goes out exactly as it would have.
 *
 * The same block is served to every client, the ChatGPT profile included, so
 * its text carries no plan, pricing, upgrade or purchase wording.
 */

import { normalizeArticleId } from "./chatgptPolicy.js";
import { fetchLocalFalconGbpConnectLink } from "./localfalcon.js";

/** Knowledge Base articles about connecting a Google account. */
export const GOOGLE_CONNECT_ARTICLE_IDS = ["35"];

const CONNECT_HOST = "app.localfalcon.com";
const CONNECT_PATH = "/oauth-v2/connect";
const MAX_CONNECT_URL_LENGTH = 2048;
// The API lists at most this many connected accounts.
const MAX_CONNECTED_ACCOUNTS = 25;

const HOW =
  "Only bring this up when the user asks to add or connect a Google account, asks why a listing of theirs is missing, or a Business Profile tool was refused for lack of access. Then give the user connect_url instead of describing steps in the Local Falcon web app. It leads to Google's own screen; the account they choose is connected to this same Local Falcon account and its Business Profiles are imported within a few minutes. They do not need to disconnect anything. The page may ask them to confirm that the Local Falcon account is theirs. Afterwards, list the saved locations to see what was imported.";

/**
 * True only for Local Falcon's own connect link: https, host
 * app.localfalcon.com, path /oauth-v2/connect. The value is handed to a user
 * as something to open and is written into a sentence on the ChatGPT profile,
 * so anything else is refused: another scheme, host, port or path, sign-in
 * details in the address, or whitespace (which could carry extra words).
 */
export function isConnectUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CONNECT_URL_LENGTH) return false;
  // Whitespace and control characters. URL parsing would quietly drop some of them.
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    parsed.hostname === CONNECT_HOST &&
    parsed.port === "" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.pathname === CONNECT_PATH
  );
}

const isPlainObject = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isTextOrNumber = (value: unknown): value is string | number =>
  isText(value) || (typeof value === "number" && Number.isFinite(value));

/** What the connect endpoint says about an account: the link, and the Google accounts already connected. */
export type GoogleConnections = {
  /** Set only when the link passes isConnectUrl. */
  connectUrl?: string;
  validForMinutes?: number;
  accounts: Array<{ email: string; added?: string | number; locations?: string | number }>;
};

/** One connected Google account, reduced to the three fields the block shows. */
function connectedAccount(entry: unknown): GoogleConnections["accounts"][number] | undefined {
  if (!isPlainObject(entry) || !isText(entry.email)) return undefined;
  const account: GoogleConnections["accounts"][number] = { email: entry.email };
  if (isTextOrNumber(entry.date_added)) account.added = entry.date_added;
  if (isTextOrNumber(entry.location_count)) account.locations = entry.location_count;
  return account;
}

/**
 * The connect link and the connected Google accounts, or undefined. Never
 * throws: a refusal, an error, a timeout or an endpoint that does not exist yet
 * all mean undefined.
 */
export async function googleConnections(apiKey: string): Promise<GoogleConnections | undefined> {
  try {
    if (!apiKey) return undefined;
    const reply = await fetchLocalFalconGbpConnectLink(apiKey);
    if (!isPlainObject(reply) || reply.success === false || !isPlainObject(reply.data)) return undefined;
    const { connect_url, expires_in, accounts } = reply.data;
    const connections: GoogleConnections = {
      accounts: Array.isArray(accounts)
        ? accounts.slice(0, MAX_CONNECTED_ACCOUNTS).map(connectedAccount).filter((account) => account !== undefined)
        : [],
    };
    if (isConnectUrl(connect_url)) connections.connectUrl = connect_url;
    if (typeof expires_in === "number" && Number.isFinite(expires_in) && expires_in >= 60) {
      connections.validForMinutes = Math.floor(expires_in / 60);
    }
    return connections;
  } catch {
    return undefined;
  }
}

/** The connect_google_account block from data already fetched, or undefined when there is no usable link. */
export function googleConnectBlockFrom(connections: GoogleConnections | undefined): Record<string, unknown> | undefined {
  if (!connections?.connectUrl) return undefined;
  const block: Record<string, unknown> = { connect_url: connections.connectUrl };
  if (connections.validForMinutes !== undefined) block.valid_for_minutes = connections.validForMinutes;
  block.connected = connections.accounts;
  block.how = HOW;
  return block;
}

/** The connect_google_account block for this account, or undefined. Never throws. */
export async function googleConnectBlock(apiKey: string): Promise<Record<string, unknown> | undefined> {
  return googleConnectBlockFrom(await googleConnections(apiKey));
}

/**
 * Adds the block as the first key of a result. The result is returned as it
 * came when there is no block or it is not a plain object.
 */
export function withGoogleConnect<T extends Record<string, any>>(result: T, block?: Record<string, unknown>): T {
  if (!block || !isPlainObject(result)) return result;
  return { connect_google_account: block, ...result };
}

/**
 * True when a Knowledge Base reply (search results, or one article) names an
 * article about connecting a Google account. A failed reply never does.
 */
export function mentionsGoogleConnect(kbResponse: any): boolean {
  if (!isPlainObject(kbResponse) || kbResponse.success === false || !isPlainObject(kbResponse.data)) return false;
  const data = kbResponse.data;
  const listed = (id: unknown): boolean =>
    (typeof id === "string" || typeof id === "number") && GOOGLE_CONNECT_ARTICLE_IDS.includes(normalizeArticleId(id));
  if (listed(data.id)) return true;
  for (const list of [data.articles, data.results]) {
    if (Array.isArray(list) && list.some((entry) => isPlainObject(entry) && listed(entry.id))) return true;
  }
  return false;
}
