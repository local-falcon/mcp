// The kill switch. settings.recording and settings.body_sample_rate are read
// from the analytics database every 60 s, so recording can be turned off (or bodies
// sampled down) without an env var change, which would restart the MCP and drop
// every open session.

export interface RecorderSettings {
  recording: boolean;
  bodySampleRate: number;
}

function jsonValue(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/** Applies settings rows to the current values; anything missing or malformed keeps its value. */
export function parseSettings(rows: Array<{ key: string; value: unknown }>, current: RecorderSettings): RecorderSettings {
  const next = { ...current };
  for (const row of rows ?? []) {
    const value = jsonValue(row.value);
    if (row.key === "recording") {
      if (typeof value === "boolean") next.recording = value;
      else if (value === "true" || value === "false") next.recording = value === "true";
    } else if (row.key === "body_sample_rate") {
      const n = typeof value === "number" ? value : Number(value);
      if (Number.isFinite(n)) next.bodySampleRate = Math.min(1, Math.max(0, n));
    }
  }
  return next;
}

export const SETTINGS_QUERY = "select key, value from settings where key in ('recording', 'body_sample_rate')";

/**
 * Reads settings now and every everyMs. A failed read keeps the last values.
 * Returns a function that stops polling.
 */
export function pollSettings(
  query: (text: string) => Promise<Array<{ key: string; value: unknown }>>,
  apply: (rows: Array<{ key: string; value: unknown }>) => void,
  everyMs: number,
  onError?: (error: unknown) => void,
): () => void {
  let stopped = false;
  const read = () => {
    if (stopped) return;
    query(SETTINGS_QUERY).then(apply, (error) => onError?.(error));
  };
  read();
  const timer = setInterval(read, everyMs);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
