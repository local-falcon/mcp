import type { Application, Request, Response } from "express";
import { resolveBaseUrl } from "./oauth/baseUrl.js";

/**
 * Last step of installing the HubSpot app.
 *
 * HubSpot counts an app as installed once its one-time code has been exchanged
 * for tokens. The access token is then used once, to confirm that the new
 * install works. After that HubSpot connects to /mcp with the user's own Local
 * Falcon sign-in, so the tokens are dropped, and nothing about the HubSpot
 * account is stored or logged.
 *
 * Off (404) unless HUBSPOT_CLIENT_ID and HUBSPOT_CLIENT_SECRET are both set.
 */
export const HUBSPOT_INSTALL_PATH = "/hubspot/install";
const TOKEN_URL = "https://api.hubspot.com/oauth/2026-09/token";
const ACCOUNT_URL = "https://api.hubapi.com/account-info/2026-09/details";
const DEFAULT_RETURN_URL = "https://app.hubspot.com/";
const TIMEOUT_MS = 15_000;
const CONFIRM_TIMEOUT_MS = 5_000;

/**
 * Where to send the browser afterwards. HubSpot passes returnUrl, but anyone can
 * write a link to this page, so only https addresses on hubspot.com are used.
 */
export function hubspotReturnUrl(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_RETURN_URL;
  try {
    const url = new URL(value);
    const onHubSpot = url.hostname === "hubspot.com" || url.hostname.endsWith(".hubspot.com");
    if (url.protocol === "https:" && onHubSpot && !url.port && !url.username && !url.password) return url.toString();
  } catch {
    // Not a web address: use the default.
  }
  return DEFAULT_RETURN_URL;
}

function sendFailure(res: Response, status: number): void {
  res
    .status(status)
    .type("html")
    .send(
      "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"UTF-8\"><title>Local Falcon for HubSpot</title></head>" +
        "<body><h1>The app was not installed</h1>" +
        "<p>Please go back to HubSpot and install Local Falcon again. " +
        "If it keeps happening, email support@localfalcon.com.</p></body></html>",
    );
}

/**
 * Reads the account's basic details once with the new token. The app is already
 * installed by now, so a problem here is logged and never shown as a failure.
 */
async function confirmInstall(accessToken: unknown): Promise<void> {
  if (typeof accessToken !== "string" || !accessToken) {
    console.error("[HubSpot] Install not confirmed: no access token");
    return;
  }
  try {
    const response = await fetch(ACCOUNT_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(CONFIRM_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (response.ok) console.log("[HubSpot] Install confirmed");
    else console.error(`[HubSpot] Install not confirmed: account details answered ${response.status}`);
  } catch (error) {
    console.error(`[HubSpot] Install not confirmed: ${error instanceof Error ? error.name : "unknown error"}`);
  }
}

export function setupHubSpotInstall(app: Application): void {
  app.get(HUBSPOT_INSTALL_PATH, async (req: Request, res: Response): Promise<void> => {
    res.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });

    const clientId = process.env.HUBSPOT_CLIENT_ID;
    const clientSecret = process.env.HUBSPOT_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      res.status(404).type("text").send("Not found");
      return;
    }

    const { code, returnUrl } = req.query;
    if (typeof code !== "string" || !code) {
      sendFailure(res, 400);
      return;
    }

    let accessToken: unknown;
    try {
      const response = await fetch(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: `${resolveBaseUrl(req)}${HUBSPOT_INSTALL_PATH}`,
          code,
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) {
        // The body can repeat the code, so it is not read or logged.
        await response.body?.cancel();
        console.error(`[HubSpot] Install failed: token exchange answered ${response.status}`);
        sendFailure(res, response.status >= 500 ? 502 : 400);
        return;
      }
      // An unreadable answer does not undo the install.
      accessToken = ((await response.json().catch(() => null)) as { access_token?: unknown } | null)?.access_token;
    } catch (error) {
      console.error(`[HubSpot] Install failed: ${error instanceof Error ? error.name : "unknown error"}`);
      sendFailure(res, 502);
      return;
    }

    console.log("[HubSpot] App installed");
    await confirmInstall(accessToken);
    res.redirect(hubspotReturnUrl(returnUrl));
  });
}
