import { renameSync } from "node:fs";

const HELD = new Set<string | undefined>(["EPERM", "EACCES", "EBUSY"]);
const WAITS_MS = [10, 20, 40, 80, 160, 320];

/**
 * Renames a file, over another if there is one. On Windows that fails while another program, such as
 * a virus scanner, has either of them open, so there it is tried again for a little over half a second.
 */
export function renameFile(from: string, to: string, platform: NodeJS.Platform = process.platform, rename: typeof renameSync = renameSync): void {
  for (let tries = 0; ; tries++) {
    try {
      return rename(from, to);
    } catch (error) {
      if (platform !== "win32" || tries >= WAITS_MS.length || !HELD.has((error as NodeJS.ErrnoException).code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAITS_MS[tries]);
    }
  }
}
