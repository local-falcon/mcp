import { run } from "./commands.js";
import { EXIT } from "./errors.js";
import { processIo } from "./terminal.js";

// Losing stderr must not end a command part way through.
process.stderr.on("error", () => {});

const argv = process.argv.slice(2);
process.exitCode = await run(argv, processIo());

// A command that was cancelled or gave up can leave a request open, which would keep the process running until it ends.
// So can the guided screen, which is what runs without arguments.
if (process.exitCode !== EXIT.ok || !argv.length) {
  process.stderr.write("", () => process.stdout.write("", () => process.exit()));
}
