/**
 * Sandboxed JavaScript execution for code mode.
 *
 * Model-written code runs in a fresh QuickJS runtime (WebAssembly, via
 * quickjs-emscripten) with no access to the host: the only capabilities are
 * the tool bridge (`lf.<tool>(args)`), `console.*` capture and `sleep(ms)`.
 * The sync WASM variant is used; host promises are bridged with
 * `context.newPromise()` and the runtime's pending jobs are pumped after every
 * host completion, which is the whole scheduler. Nothing in the VM progresses
 * between `executePendingJobs` calls.
 *
 * Each execution instantiates its own WASM module (3-7 ms). Runtimes in one
 * module share its linear memory, which never shrinks, and a module whose
 * runtime was torn down mid-evaluation (a host stack overflow, an emscripten
 * abort) is unusable afterwards. A module per execution keeps both faults local
 * to that execution and lets its memory go to the garbage collector.
 *
 * This module has no MCP dependencies so it can be tested on its own.
 */
import {
  newQuickJSWASMModule,
  newVariant,
  RELEASE_SYNC,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from "quickjs-emscripten";

export interface SandboxLimits {
  /** Wall-clock limit for the whole execution, including time spent awaiting tools. */
  timeoutMs: number;
  /** Time the VM may spend executing JavaScript. The VM runs on the main thread, so this bounds how long one execution can block other sessions. */
  cpuMs: number;
  /**
   * Memory cap for this execution, at least 16 MB. Enforced as the maximum of
   * the execution's own WebAssembly memory, because QuickJS's `setMemoryLimit`
   * does not stop string or array growth in this build (measured: an 8 MB
   * limit let a script reach 1 GB). Growth past the cap fails inside the VM as
   * `InternalError: out of memory`, which the script can catch.
   */
  memoryLimitBytes: number;
  /**
   * QuickJS stack limit. Must stay well under what the host's stack can take:
   * QuickJS checks its shadow stack, but each interpreter frame also consumes
   * host stack, and past ~96 KB the host overflows first (measured on Node 22
   * and Bun 1.4), which corrupts the runtime instead of throwing in the VM.
   */
  maxStackBytes: number;
  /** Bridged tool calls allowed per execution. */
  maxToolCalls: number;
  /** Size of the serialized return value kept; larger values are truncated. */
  maxOutputBytes: number;
  /** Size of captured console output kept. */
  maxLogBytes: number;
}

export const SANDBOX_DEFAULTS: Readonly<SandboxLimits> = Object.freeze({
  timeoutMs: 60_000,
  cpuMs: 10_000,
  memoryLimitBytes: 64 * 1024 * 1024,
  maxStackBytes: 48 * 1024,
  maxToolCalls: 50,
  maxOutputBytes: 200 * 1024,
  maxLogBytes: 64 * 1024,
});

/** The largest timeout a caller may request per execution. */
export const SANDBOX_MAX_TIMEOUT_MS = 10 * 60_000;
/** WebAssembly page size. */
const WASM_PAGE = 65_536;
/** The module's own initial memory (emscripten INITIAL_MEMORY, 16 MB); the cap cannot be lower. */
const MIN_MEMORY_MB = 16;
const MAX_MEMORY_MB = 1024;
/** Largest stack limit that is still caught by QuickJS before the host stack overflows. */
const MAX_STACK_KB = 64;
/** Longest single `sleep(ms)` inside the sandbox. */
const MAX_SLEEP_MS = 30_000;
/** Executions that may run at once per process; the rest queue. Bounds total WASM memory. */
const DEFAULT_MAX_CONCURRENT = 4;

export type SandboxErrorKind = "script" | "timeout" | "aborted" | "memory" | "sandbox";

export interface SandboxToolCall {
  tool: string;
  ms: number;
  ok: boolean;
}

export interface SandboxOutcome {
  /** The script's return value, parsed from JSON. A string when truncated. */
  result?: unknown;
  logs: string[];
  toolCalls: SandboxToolCall[];
  /** Set when the result or the logs were cut to fit their limits. */
  truncated?: boolean;
  error?: { kind: SandboxErrorKind; message: string; stack?: string };
}

export interface SandboxOptions {
  code: string;
  /** Names exposed as `lf.<name>`. */
  toolNames: readonly string[];
  /**
   * Performs one bridged tool call and returns the tool's text content.
   * Throw to reject the call inside the VM; the error message is what the
   * script sees. `signal` is aborted when the execution ends for any reason.
   */
  callTool: (name: string, args: unknown, signal: AbortSignal) => Promise<string>;
  limits: SandboxLimits;
  /** Abort from the caller, e.g. the MCP request's own signal. */
  signal?: AbortSignal;
}

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    console.warn(`[code-mode] Ignoring ${name}=${JSON.stringify(raw)}: not a number; using ${fallback}`);
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** Limits from the environment, with per-call overrides clamped to the same ranges. */
export function resolveSandboxLimits(env: NodeJS.ProcessEnv = process.env, overrides: Partial<SandboxLimits> = {}): SandboxLimits {
  const limits: SandboxLimits = {
    timeoutMs: envInt(env, "CODE_MODE_TIMEOUT_MS", SANDBOX_DEFAULTS.timeoutMs, 1_000, SANDBOX_MAX_TIMEOUT_MS),
    cpuMs: envInt(env, "CODE_MODE_CPU_MS", SANDBOX_DEFAULTS.cpuMs, 100, SANDBOX_MAX_TIMEOUT_MS),
    memoryLimitBytes: envInt(env, "CODE_MODE_MEMORY_LIMIT_MB", SANDBOX_DEFAULTS.memoryLimitBytes / (1024 * 1024), MIN_MEMORY_MB, MAX_MEMORY_MB) * 1024 * 1024,
    maxStackBytes: envInt(env, "CODE_MODE_MAX_STACK_KB", SANDBOX_DEFAULTS.maxStackBytes / 1024, 8, MAX_STACK_KB) * 1024,
    maxToolCalls: envInt(env, "CODE_MODE_MAX_TOOL_CALLS", SANDBOX_DEFAULTS.maxToolCalls, 1, 1_000),
    maxOutputBytes: envInt(env, "CODE_MODE_MAX_OUTPUT_KB", SANDBOX_DEFAULTS.maxOutputBytes / 1024, 1, 10_240) * 1024,
    maxLogBytes: SANDBOX_DEFAULTS.maxLogBytes,
  };
  if (overrides.timeoutMs !== undefined) limits.timeoutMs = Math.min(SANDBOX_MAX_TIMEOUT_MS, Math.max(1_000, Math.floor(overrides.timeoutMs)));
  if (overrides.maxStackBytes !== undefined) limits.maxStackBytes = Math.min(MAX_STACK_KB * 1024, Math.max(8 * 1024, Math.floor(overrides.maxStackBytes)));
  if (overrides.memoryLimitBytes !== undefined) {
    limits.memoryLimitBytes = Math.min(MAX_MEMORY_MB, Math.max(MIN_MEMORY_MB, Math.floor(overrides.memoryLimitBytes / (1024 * 1024)))) * 1024 * 1024;
  }
  for (const key of ["cpuMs", "maxToolCalls", "maxOutputBytes", "maxLogBytes"] as const) {
    if (overrides[key] !== undefined) limits[key] = overrides[key] as number;
  }
  return limits;
}

// ── Concurrency gate ──────────────────────────────────────────────────────
let running = 0;
const waiting: Array<() => void> = [];
function maxConcurrent(): number {
  return envInt(process.env, "CODE_MODE_MAX_CONCURRENT", DEFAULT_MAX_CONCURRENT, 1, 64);
}
async function acquireSlot(signal?: AbortSignal): Promise<() => void> {
  if (running >= maxConcurrent()) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = waiting.indexOf(wake);
        if (index >= 0) waiting.splice(index, 1);
        reject(new Error("aborted while queued"));
      };
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.push(wake);
    });
  }
  running++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    running--;
    waiting.shift()?.();
  };
}

// Runs inside the VM once the host functions are installed on `__host`.
// It is the only code that ever sees `__host`; the global is removed before
// the user's code runs, and `lf` is frozen with a null prototype.
const PRELUDE = `(() => {
  const host = globalThis.__host;
  delete globalThis.__host;
  const names = JSON.parse(host.tools);
  const lf = Object.create(null);
  for (const name of names) {
    lf[name] = async (args) => {
      const text = await host.callTool(name, JSON.stringify(args ?? {}));
      try { return JSON.parse(text); } catch { return text; }
    };
  }
  Object.freeze(lf);
  const fixed = (name, value) => Object.defineProperty(globalThis, name, { value, writable: false, configurable: false, enumerable: true });
  fixed("lf", lf);
  fixed("localfalcon", lf);
  fixed("sleep", (ms) => host.sleep(Number(ms) || 0));
  const fmt = (v) => {
    if (typeof v === "string") return v;
    if (v instanceof Error) return v.stack || String(v);
    try { const s = JSON.stringify(v); return s === undefined ? String(v) : s; } catch { return String(v); }
  };
  const mk = (level) => (...a) => { host.log(level, a.map(fmt).join(" ")); };
  fixed("console", Object.freeze({ log: mk("log"), info: mk("info"), warn: mk("warn"), error: mk("error"), debug: mk("debug") }));
})();`;

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : JSON.stringify(error) ?? String(error);
}

/** Reads a thrown VM value as { message, stack }. Never throws. */
function describeThrown(vm: QuickJSContext, handle: QuickJSHandle): { message: string; stack?: string; name?: string } {
  try {
    const dumped: any = vm.dump(handle);
    if (dumped && typeof dumped === "object" && typeof dumped.message === "string") {
      const name = typeof dumped.name === "string" ? dumped.name : "Error";
      return { name, message: name === "Error" || !name ? dumped.message : `${name}: ${dumped.message}`, stack: typeof dumped.stack === "string" ? dumped.stack.trimEnd() : undefined };
    }
    return { message: typeof dumped === "string" ? dumped : JSON.stringify(dumped) ?? String(dumped) };
  } catch (error) {
    return { message: `Script failed and the error could not be read: ${errorMessage(error)}` };
  }
}

/**
 * Runs `code` as the body of an async function and returns its result, logs
 * and tool-call ledger. Resolves for every outcome; only a programming error
 * in this module can make it reject.
 */
export async function runSandboxedCode(opts: SandboxOptions): Promise<SandboxOutcome> {
  const outcome: SandboxOutcome = { logs: [], toolCalls: [] };
  if (opts.signal?.aborted) {
    outcome.error = { kind: "aborted", message: "Execution was cancelled before it started." };
    return outcome;
  }
  let release: () => void;
  try {
    release = await acquireSlot(opts.signal);
  } catch {
    outcome.error = { kind: "aborted", message: "Execution was cancelled while waiting for a sandbox slot." };
    return outcome;
  }
  try {
    return await execute(opts, outcome);
  } finally {
    release();
  }
}

async function execute(opts: SandboxOptions, outcome: SandboxOutcome): Promise<SandboxOutcome> {
  const { limits } = opts;
  // The execution's own linear memory, capped. A smaller maximum than the
  // module declares is a valid import; growth past it fails as a VM OOM.
  const memoryPages = Math.max(MIN_MEMORY_MB * 1024 * 1024, limits.memoryLimitBytes) / WASM_PAGE;
  const memory = new WebAssembly.Memory({ initial: (MIN_MEMORY_MB * 1024 * 1024) / WASM_PAGE, maximum: Math.ceil(memoryPages) });
  const QuickJS = await newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmMemory: memory }));
  const atMemoryCap = () => memory.buffer.byteLength >= Math.ceil(memoryPages) * WASM_PAGE;
  const runtime = QuickJS.newRuntime();
  const vm = runtime.newContext();
  const execAbort = new AbortController();
  const inflight = new Set<QuickJSDeferredPromise>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const state = {
    finished: false,
    // The runtime threw on the host side mid-evaluation and must not be touched again.
    poisoned: false,
    // Why the VM was stopped early; the first reason wins.
    stop: undefined as { kind: SandboxErrorKind; message: string } | undefined,
    cpuUsedMs: 0,
    sliceStart: undefined as number | undefined,
    logBytes: 0,
    logTruncated: false,
  };
  const startedAt = Date.now();
  const deadline = startedAt + limits.timeoutMs;

  // Resolves when something other than the script itself ends the run.
  let endEarly!: () => void;
  const ended = new Promise<void>(resolve => { endEarly = resolve; });
  const stop = (kind: SandboxErrorKind, message: string) => {
    state.stop ??= { kind, message };
    endEarly();
  };
  const usable = () => !state.finished && !state.poisoned && vm.alive;

  const cpuUsed = () => state.cpuUsedMs + (state.sliceStart === undefined ? 0 : performance.now() - state.sliceStart);
  // Called by QuickJS while it executes. It cannot fire while the VM is idle
  // awaiting a host promise; the deadline timer below covers that case.
  runtime.setInterruptHandler(() => {
    if (state.stop) return true;
    if (Date.now() > deadline) {
      state.stop = { kind: "timeout", message: `Execution exceeded the ${limits.timeoutMs} ms time limit.` };
      return true;
    }
    if (cpuUsed() > limits.cpuMs) {
      state.stop = { kind: "timeout", message: `Script exceeded its ${limits.cpuMs} ms CPU budget. Move work into tool calls or reduce the data processed in code.` };
      return true;
    }
    return false;
  });
  runtime.setMemoryLimit(limits.memoryLimitBytes);
  runtime.setMaxStackSize(limits.maxStackBytes);

  /**
   * Runs a slice of VM code while accounting its CPU time. A host-side throw
   * (a host stack overflow, an emscripten abort) leaves QuickJS mid-evaluation;
   * the runtime is then poisoned and never disposed, only dropped.
   */
  const slice = <T>(run: () => T): T | undefined => {
    if (!usable()) return undefined;
    state.sliceStart = performance.now();
    try {
      return run();
    } catch (error) {
      state.poisoned = true;
      const message = errorMessage(error);
      stop("script", /stack/i.test(message)
        ? `Script exceeded the sandbox call stack (recursion too deep): ${message}`
        : `The sandbox failed while running the script: ${message}`);
      return undefined;
    } finally {
      state.cpuUsedMs += performance.now() - state.sliceStart;
      state.sliceStart = undefined;
    }
  };

  const classify = (thrown: { message: string; name?: string }): SandboxErrorKind => {
    if (state.stop) return state.stop.kind;
    if (/out of memory/i.test(thrown.message)) return "memory";
    // With no memory left QuickJS cannot build the error object either; the
    // thrown value then reads as empty while the memory sits at its cap.
    if (atMemoryCap() && (thrown.message === "" || thrown.message === "null" || thrown.message === "undefined")) return "memory";
    if (thrown.name === "InternalError" && /interrupted/i.test(thrown.message)) return opts.signal?.aborted ? "aborted" : "timeout";
    return "script";
  };

  /** Lets queued VM jobs run. Every path that can unblock VM code ends here. */
  const pump = () => {
    const result = slice(() => runtime.executePendingJobs());
    if (result?.error) {
      const thrown = describeThrown(vm, result.error);
      result.error.dispose();
      stop(classify(thrown), thrown.message);
    }
  };

  /** Settles a bridged promise unless the run is already over. */
  const settle = (deferred: QuickJSDeferredPromise, how: "resolve" | "reject", make: () => QuickJSHandle) => {
    if (!usable() || !deferred.alive) return;
    try {
      make().consume(handle => deferred[how](handle));
    } catch (error) {
      // Allocating the value failed, which happens once the memory limit is hit.
      stop("memory", `The sandbox ran out of memory while receiving a result: ${errorMessage(error)}`);
    }
  };

  const log = (level: string, text: string) => {
    if (state.logTruncated) return;
    const line = `[${level}] ${text}`;
    if (state.logBytes + line.length > limits.maxLogBytes) {
      state.logTruncated = true;
      outcome.truncated = true;
      outcome.logs.push(`[sandbox] console output truncated at ${limits.maxLogBytes} bytes`);
      return;
    }
    outcome.logs.push(line);
    state.logBytes += line.length;
  };

  try {
    const host = vm.newObject();
    vm.newString(JSON.stringify(opts.toolNames)).consume(h => vm.setProp(host, "tools", h));

    vm.newFunction("callTool", (nameHandle, argsHandle) => {
      const name = vm.getString(nameHandle);
      const argsJson = vm.getString(argsHandle);
      if (state.finished || state.stop) throw new Error("Execution has ended; no further tool calls are accepted.");
      if (outcome.toolCalls.length >= limits.maxToolCalls) {
        throw new Error(`Tool call limit reached: at most ${limits.maxToolCalls} tool calls per execution.`);
      }
      let args: unknown;
      try {
        args = JSON.parse(argsJson);
      } catch (error) {
        throw new Error(`Arguments for ${name} are not JSON-serializable: ${errorMessage(error)}`);
      }
      const record: SandboxToolCall = { tool: name, ms: 0, ok: false };
      outcome.toolCalls.push(record);
      const deferred = vm.newPromise();
      inflight.add(deferred);
      const t0 = performance.now();
      Promise.resolve()
        .then(() => opts.callTool(name, args, execAbort.signal))
        .then(
          text => {
            record.ms = Math.round(performance.now() - t0);
            record.ok = true;
            settle(deferred, "resolve", () => vm.newString(text));
          },
          error => {
            record.ms = Math.round(performance.now() - t0);
            const message = errorMessage(error);
            settle(deferred, "reject", () => vm.newError({ name: "ToolError", message }));
          },
        )
        .finally(() => {
          inflight.delete(deferred);
          if (!state.poisoned) deferred.dispose();
          pump();
        });
      return deferred.handle;
    }).consume(h => vm.setProp(host, "callTool", h));

    vm.newFunction("sleep", msHandle => {
      const ms = Math.min(MAX_SLEEP_MS, Math.max(0, vm.getNumber(msHandle)));
      const deferred = vm.newPromise();
      inflight.add(deferred);
      const timer = setTimeout(() => {
        timers.delete(timer);
        settle(deferred, "resolve", () => vm.undefined);
        inflight.delete(deferred);
        if (!state.poisoned) deferred.dispose();
        pump();
      }, ms);
      timers.add(timer);
      return deferred.handle;
    }).consume(h => vm.setProp(host, "sleep", h));

    vm.newFunction("log", (levelHandle, textHandle) => {
      log(vm.getString(levelHandle), vm.getString(textHandle));
    }).consume(h => vm.setProp(host, "log", h));

    host.consume(h => vm.setProp(vm.global, "__host", h));

    const prelude = slice(() => vm.evalCode(PRELUDE, "prelude.js", { type: "global" }));
    if (!prelude || prelude.error) {
      const message = prelude ? describeThrown(vm, prelude.error!).message : state.stop?.message ?? "unknown";
      prelude?.error?.dispose();
      outcome.error = { kind: "sandbox", message: `Sandbox setup failed: ${message}` };
      return outcome;
    }
    prelude.value.dispose();

    // The user's code is the body of an async function, so `return` yields the
    // result and `await` works. The result is serialized inside the VM. The
    // code starts on line 1 of code.js so stack traces line up.
    const wrapped = `(async () => {${opts.code}\n})().then(v => { const s = JSON.stringify(v === undefined ? null : v); return s === undefined ? "null" : s; })`;
    const evaluated = slice(() => vm.evalCode(wrapped, "code.js", { type: "global" }));
    if (!evaluated) {
      outcome.error = { kind: state.stop!.kind, message: state.stop!.message };
      return outcome;
    }
    if (evaluated.error) {
      const thrown = describeThrown(vm, evaluated.error);
      evaluated.error.dispose();
      outcome.error = { kind: classify(thrown), message: state.stop?.message ?? thrown.message, stack: thrown.stack };
      return outcome;
    }
    const settled = evaluated.value.consume(h => vm.resolvePromise(h));
    settled.catch(() => undefined);

    const deadlineTimer = setTimeout(() => stop("timeout", `Execution exceeded the ${limits.timeoutMs} ms time limit.`), Math.max(0, deadline - Date.now()));
    deadlineTimer.unref?.();
    timers.add(deadlineTimer);
    const onAbort = () => stop("aborted", "Execution was cancelled by the client.");
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      pump();
      const winner = await Promise.race([settled.then(result => ({ result })), ended.then(() => ({ result: undefined }))]);
      const result = winner.result;
      if (state.stop || !result) {
        // The script may have settled too (an interrupt rejects its promise);
        // the stop reason is the better message, but the handle still needs disposing.
        if (result && !state.poisoned) (result.error ?? result.value).dispose();
        const reason = state.stop ?? { kind: "sandbox" as const, message: "Execution ended without a result." };
        outcome.error = { kind: reason.kind, message: reason.message };
        return outcome;
      }
      if (result.error) {
        const thrown = describeThrown(vm, result.error);
        result.error.dispose();
        outcome.error = { kind: classify(thrown), message: thrown.message, stack: thrown.stack };
        return outcome;
      }
      let text: string;
      try {
        text = vm.getString(result.value);
      } finally {
        result.value.dispose();
      }
      if (text.length > limits.maxOutputBytes) {
        outcome.result = text.slice(0, limits.maxOutputBytes);
        outcome.truncated = true;
        outcome.logs.push(`[sandbox] result truncated: ${text.length} bytes exceeds the ${limits.maxOutputBytes} byte limit; return less data or aggregate in code`);
      } else {
        try {
          outcome.result = JSON.parse(text);
        } catch {
          outcome.result = text;
        }
      }
      return outcome;
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
    }
  } finally {
    // Order matters: mark finished so late completions become no-ops, cancel
    // bridged work, then release the VM. An unsettled deferred must be disposed
    // before the context, or the context reports the leak. A poisoned runtime
    // is dropped with its module instead; disposing it would abort the WASM.
    state.finished = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    execAbort.abort();
    if (!state.poisoned) {
      try {
        runtime.removeInterruptHandler();
        for (const deferred of inflight) deferred.dispose();
        inflight.clear();
        vm.dispose();
        runtime.dispose();
      } catch (error) {
        console.error(`[code-mode] sandbox teardown failed: ${errorMessage(error)}`);
      }
    }
  }
}
