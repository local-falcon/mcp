import crypto from "crypto";

// API keys, OAuth access tokens, OAuth codes, refresh tokens and the client
// secret are never stored. Each becomes HMAC-SHA256(MCPA_FP_SALT, secret), hex,
// first 32 characters. The nightly job fingerprints Local Falcon's own key
// records with the same salt to map a fingerprint to an account.

let salt: string | undefined;

export function setFingerprintSalt(value: string | undefined): void {
  salt = value && value.length > 0 ? value : undefined;
}

export function hasFingerprintSalt(): boolean {
  return salt !== undefined;
}

/** HMAC-SHA256 with MCPA_FP_SALT, hex, first 32. Undefined without a salt: never unsalted. */
export function fingerprint(secret: string | undefined | null): string | undefined {
  if (!salt || typeof secret !== "string" || secret.length === 0) return undefined;
  return crypto.createHmac("sha256", salt).update(secret).digest("hex").slice(0, 32);
}

/** The bearer token from an Authorization header value, if it has one. */
export function bearerToken(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== "string") return undefined;
  const [type, token] = value.split(" ");
  return type?.toLowerCase() === "bearer" && token ? token : undefined;
}

const SECRET_HEADER = /authorization|cookie|api[-_]?key|token|secret|password/i;

/** Copies headers, replacing anything credential-shaped with "fp:<fingerprint>". */
export function redactHeaders(
  headers: Headers | Record<string, string | string[] | undefined> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  const entries: Array<[string, unknown]> =
    typeof (headers as Headers).forEach === "function" && typeof (headers as Headers).get === "function"
      ? (() => {
          const list: Array<[string, unknown]> = [];
          (headers as Headers).forEach((v, k) => list.push([k, v]));
          return list;
        })()
      : Object.entries(headers as Record<string, unknown>);
  for (const [name, raw] of entries) {
    if (raw === undefined) continue;
    const value = Array.isArray(raw) ? raw.join(", ") : String(raw);
    if (SECRET_HEADER.test(name)) {
      const secret = name.toLowerCase() === "authorization" ? bearerToken(value) ?? value : value;
      out[name] = `fp:${fingerprint(secret) ?? "unsalted"}`;
    } else {
      out[name] = value;
    }
  }
  return out;
}
