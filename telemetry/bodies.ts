import crypto from "crypto";

// Bodies are stored once per sha256 per UTC day. The MCP only hashes; Postgres
// compresses (lz4), so there is no gzip on the event loop. Bodies above the
// large-body threshold are hashed with WebCrypto, which runs off the event loop.

export interface BodyRef {
  sha: Buffer;
  bytes: number;
  data: Buffer;
}

export const DEFAULT_LARGE_BODY_BYTES = 4 * 1024 * 1024;

export async function bodyRef(
  body: Buffer | string,
  largeBodyBytes = DEFAULT_LARGE_BODY_BYTES,
): Promise<BodyRef> {
  const data = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  if (data.length <= largeBodyBytes) {
    return { sha: crypto.createHash("sha256").update(data).digest(), bytes: data.length, data };
  }
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    data.buffer.slice(data.byteOffset, data.byteOffset + data.length) as ArrayBuffer,
  );
  return { sha: Buffer.from(digest), bytes: data.length, data };
}

/** UTC day, YYYY-MM-DD: the bodies partition and dedupe key. */
export function utcDay(at: Date = new Date()): string {
  return at.toISOString().slice(0, 10);
}

/** Remembers which (day, sha) bodies were already written, so each is sent once. */
export class ShaLru {
  private readonly seen = new Map<string, true>();
  constructor(private readonly max = 50_000) {}

  has(key: string): boolean {
    return this.seen.has(key);
  }

  add(key: string): void {
    this.seen.delete(key);
    this.seen.set(key, true);
    while (this.seen.size > this.max) this.seen.delete(this.seen.keys().next().value!);
  }

  get size(): number {
    return this.seen.size;
  }
}
