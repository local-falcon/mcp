import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import fetch from "node-fetch";
import type { Io } from "./commands.js";
import { parseKey } from "./config.js";
import { CliError, EXIT } from "./errors.js";

const SIGN_IN_SERVER = "https://mcp.localfalcon.com";
const CLIENT_ID = "localfalcon-cli";
const REPLY_TIMEOUT_MS = 5 * 60_000;
const TOKEN_TIMEOUT_MS = 30_000;

/** Answers the browser with a fixed page. Nothing from the request is repeated in it. */
function sendPage(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    Connection: "close",
  });
  res.end(`<!doctype html><html lang="en"><title>Local Falcon</title><p>${text}</p></html>`);
}

/** Waits for the browser to bring back a code that belongs to this sign-in. */
function waitForCode(listener: Server, host: string, state: string): Promise<string> {
  return new Promise((resolve, reject) => {
    listener.on("request", (req, res) => {
      // Other web pages can send requests here too. Only the browser going to this exact address
      // counts, not another name for this machine or something loaded by a page.
      const loadedAs = req.headers["sec-fetch-dest"];
      if (req.headers.host !== host || (loadedAs !== undefined && loadedAs !== "document")) {
        return sendPage(res, 403, "Not allowed.");
      }
      const [path, query] = (req.url ?? "").split("?", 2);
      if (req.method !== "GET" || path !== "/callback") return sendPage(res, 404, "Not found.");

      const params = new URLSearchParams(query);
      const returned = params.get("state");
      const error = params.get("error");
      const code = params.get("code");
      // The sign-in server leaves the state out when it passes on a refusal. Accepting that can
      // only end this sign-in; a code is never accepted without the state.
      const ours = returned === state || (error !== null && returned === null);
      if (!ours || (!error && !code)) return sendPage(res, 400, "This reply does not belong to the current sign-in.");

      // The listener is closed once the wait ends, so the page has to be sent first.
      if (error) {
        const message = error === "access_denied" ? "Sign-in was not approved." : "Sign-in was not completed.";
        res.on("close", () => reject(new CliError(message, EXIT.signIn)));
        return sendPage(res, 200, `${message} You can close this tab.`);
      }
      res.on("close", () => resolve(code!));
      sendPage(res, 200, "Return to your terminal to finish signing in. You can close this tab.");
    });
  });
}

/** Trades the code for the API key. The reply is never shown: it can hold the key. */
async function exchangeCode(server: string, form: Record<string, string>, signal: AbortSignal): Promise<string> {
  let status: number;
  let text: string;
  try {
    const response = await fetch(`${server}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams(form),
      // Following a redirect could send the code and verifier to another address.
      redirect: "manual",
      signal,
    });
    status = response.status;
    text = await response.text();
  } catch {
    if (signal.aborted) throw signal.reason;
    throw new CliError("Could not reach Local Falcon to finish signing in. Try again.", EXIT.apiFailure);
  }

  if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
    throw new CliError("Local Falcon refused the sign-in. Try again.", EXIT.signIn);
  }
  if (status !== 200) {
    throw new CliError(`Local Falcon could not finish the sign-in (HTTP ${status}). Try again later.`, EXIT.apiFailure);
  }
  let token: unknown;
  try {
    token = JSON.parse(text)?.access_token;
  } catch {
    // Reported below, without the parser's message: it can quote the reply.
  }
  const key = typeof token === "string" && token === token.trim() ? parseKey(token) : undefined;
  if (!key) throw new CliError("Local Falcon sent a sign-in reply that could not be read.", EXIT.apiFailure);
  return key;
}

/**
 * Signs in through the browser and returns the API key, which the caller must check before
 * saving. The browser brings a one-time code to a listener on this machine, and the code only
 * works together with a verifier that never leaves this process until it is exchanged.
 * `server` stands in for the real one in tests.
 */
export async function browserLogin(
  io: Io,
  open: (url: string) => Promise<boolean>,
  server = SIGN_IN_SERVER,
): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const listener = createServer();

  const stop = new AbortController();
  const stopped = new Promise<never>((_, reject) => {
    stop.signal.addEventListener("abort", () => reject(stop.signal.reason));
  });
  stopped.catch(() => {}); // It can end while nothing is waiting on it.
  const interrupt = () => stop.abort(new CliError("Cancelled. Nothing was saved.", EXIT.notRun));
  const stopAfter = (ms: number, message: string, exit: number) =>
    io.after(ms, () => stop.abort(new CliError(message, exit)));
  let cancel = () => {};

  process.on("SIGINT", interrupt);
  try {
    await new Promise<void>((resolve, reject) => {
      listener.on("error", (error: NodeJS.ErrnoException) =>
        reject(new CliError(`Could not listen for the browser's reply (${error.code}).`, EXIT.apiFailure)),
      );
      listener.listen(0, "127.0.0.1", resolve);
    });
    const redirectUri = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/callback`;
    const link = `${server}/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: redirectUri,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state,
      scope: "api offline_access",
    })}`;

    cancel = stopAfter(REPLY_TIMEOUT_MS, "Sign-in was not approved in time. Run the command again.", EXIT.signIn);
    const reply = waitForCode(listener, new URL(redirectUri).host, state);
    io.err(
      "Opening your browser to sign in to Local Falcon.\n" +
        `If it does not open, use this link on this computer to approve the sign-in:\n\n${link}\n\n` +
        "Waiting for your approval. Press Ctrl-C to cancel.\n",
    );
    void open(link)
      .catch(() => false)
      .then((opened) => {
        if (!opened) io.err("The browser could not be opened. Open the link above to continue.\n");
      });
    const code = await Promise.race([reply, stopped]);

    cancel();
    cancel = stopAfter(TOKEN_TIMEOUT_MS, "Local Falcon took too long to finish the sign-in. Try again.", EXIT.apiFailure);
    return await exchangeCode(
      server,
      { grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: CLIENT_ID, code_verifier: verifier },
      stop.signal,
    );
  } finally {
    cancel();
    process.off("SIGINT", interrupt);
    listener.close();
    // Browsers keep spare connections open, which would keep the process running.
    listener.closeAllConnections();
  }
}

/** The program that opens an address in the default browser. */
export function browserCommand(
  platform: NodeJS.Platform,
  url: string,
  env: Record<string, string | undefined>,
): { file: string; args: string[] } {
  if (platform === "darwin") return { file: "open", args: [url] };
  if (platform !== "win32") return { file: "xdg-open", args: [url] };
  // The full path, because Windows looks for a bare name in the current folder first.
  const windows = env.SystemRoot ?? "C:\\Windows";
  return { file: `${windows}\\System32\\rundll32.exe`, args: ["url.dll,FileProtocolHandler", url] };
}

/** Starts a program without a shell and leaves it running. Returns false if it cannot start. */
export function launch(file: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => resolve(false));
    child.on("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}

export async function openBrowser(url: string): Promise<boolean> {
  const { file, args } = browserCommand(process.platform, url, process.env);
  return launch(file, args);
}
