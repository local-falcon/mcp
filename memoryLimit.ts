import os from "node:os";

/**
 * How much memory this process may use, and whether it is close to it.
 *
 * The V8 figure the server used before (`heap_size_limit`) is not the
 * container's limit: under Bun it is Bun's own number and does not move with
 * the instance size, so a warning based on it never fires on the hosted server.
 * What the platform kills the process for is resident memory (RSS) against the
 * container limit, so that is what is compared here when the limit is known.
 */

/** Where the runtime's own view of the limit comes from. Replaceable in tests. */
export interface MemoryProbe {
  constrainedMemory?: () => unknown;
  totalmem: () => number;
}

const runtimeProbe = (): MemoryProbe => ({
  constrainedMemory:
    typeof process.constrainedMemory === "function" ? () => process.constrainedMemory() : undefined,
  totalmem: () => os.totalmem(),
});

const BYTES_PER_MB = 1024 * 1024;

/**
 * The memory limit in bytes, or `undefined` when it is not known.
 *
 * 1. `MEMORY_LIMIT_MB`, when it is a positive number. Set it to the instance's
 *    memory when the runtime cannot see the limit itself.
 * 2. `process.constrainedMemory()`, when the runtime has it and it returns a
 *    positive value below the machine's total memory. With no container limit
 *    Node returns 0 and Bun returns the machine's total; neither is a limit.
 * 3. Otherwise unknown. The machine's total memory is never used as a stand-in:
 *    on a shared host it says nothing about when this process is killed.
 */
export function memoryLimitBytes(
  env: Record<string, string | undefined> = process.env,
  probe: MemoryProbe = runtimeProbe()
): number | undefined {
  const configured = (env.MEMORY_LIMIT_MB ?? "").trim();
  if (configured !== "") {
    const megabytes = Number(configured);
    if (Number.isFinite(megabytes) && megabytes > 0) return megabytes * BYTES_PER_MB;
  }

  if (probe.constrainedMemory) {
    let constrained: unknown;
    try {
      constrained = probe.constrainedMemory();
    } catch {
      constrained = undefined;
    }
    if (typeof constrained === "number" && Number.isFinite(constrained) &&
        constrained > 0 && constrained < probe.totalmem()) {
      return constrained;
    }
  }

  return undefined;
}

/** True when resident memory is at or above `ratio` of the limit. */
export function isMemoryPressure(rssBytes: number, limitBytes: number, ratio = 0.8): boolean {
  if (!Number.isFinite(rssBytes) || !Number.isFinite(limitBytes) || limitBytes <= 0) return false;
  return rssBytes / limitBytes >= ratio;
}

export interface MemoryReading {
  rssBytes: number;
  /** From memoryLimitBytes(); undefined when the limit is not known. */
  limitBytes: number | undefined;
  heapUsedBytes: number;
  /** V8's heap_size_limit. */
  heapLimitBytes: number;
  sessions: number;
}

/**
 * The line to log when memory is under pressure, or `undefined` when it is not.
 *
 * With a known limit, resident memory against that limit decides, and the V8
 * heap figure does not. Without one, the earlier heap-based check applies and
 * its wording is unchanged.
 */
export function memoryPressureWarning(reading: MemoryReading, ratio = 0.8): string | undefined {
  const { rssBytes, limitBytes, heapUsedBytes, heapLimitBytes, sessions } = reading;
  const mb = (bytes: number) => Math.round(bytes / BYTES_PER_MB);

  if (limitBytes !== undefined) {
    if (!isMemoryPressure(rssBytes, limitBytes, ratio)) return undefined;
    return (
      `[Memory] Resident memory at ${((rssBytes / limitBytes) * 100).toFixed(1)}% of the memory limit ` +
      `(${mb(rssBytes)}MB used / ${mb(limitBytes)}MB limit, heap ${mb(heapUsedBytes)}MB) ` +
      `across ${sessions} sessions. Consider lowering MAX_SESSIONS.`
    );
  }

  const heapRatio = heapUsedBytes / heapLimitBytes;
  if (heapRatio < ratio) return undefined;
  return (
    `[Memory] Heap at ${(heapRatio * 100).toFixed(1)}% of limit ` +
    `(${mb(heapUsedBytes)}MB used / ${mb(heapLimitBytes)}MB limit, rss ${mb(rssBytes)}MB) ` +
    `across ${sessions} sessions. Sessions cost ~1.3MB each; consider lowering ` +
    `MAX_SESSIONS or raising --max-old-space-size.`
  );
}
