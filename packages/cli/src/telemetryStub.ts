import { noteReply } from "./replies.js";

// The bundle uses these in place of telemetry/{recorder,trace,wrap}.ts, which
// record the hosted server's usage. The command-line tool records nothing: it only
// looks at when a reply says to try again.

export const recorder = { active: false };

export function noteQueueWait(): void {}

export function withAttempt<T>(_attempt: number, fn: () => T): T {
  return fn();
}

export function startApiCall(): undefined {}

export function endApiCall(_call: undefined, response: Parameters<typeof noteReply>[0]): void {
  noteReply(response);
}

export function failApiCall(): void {}

export function attachResponseBody(): void {}
