import { AsyncLocalStorage } from "node:async_hooks";

/** What the last reply to a call said besides its body. */
export type ReplyNotes = { retryAfter?: string };

const current = new AsyncLocalStorage<ReplyNotes>();

/** Runs some requests, and keeps what is noted of their replies in `notes`. */
export const notingReplies = <T>(notes: ReplyNotes, fn: () => Promise<T>): Promise<T> => current.run(notes, fn);

/** Called with every reply, whose headers the shared client does not pass on. */
export function noteReply(response: { headers?: { get(name: string): string | null } }): void {
  const notes = current.getStore();
  if (notes) notes.retryAfter = response.headers?.get("retry-after") ?? undefined;
}
