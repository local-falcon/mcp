import { run } from "./commands.js";
import { processIo } from "./terminal.js";

// Losing stderr must not end a command part way through.
process.stderr.on("error", () => {});

const argv = process.argv.slice(2);
process.exitCode = await run(argv, processIo());

// A request that was given up on can still be open, after a command that worked too, and would keep the process running.
// So it is ended here, once everything has been written.
process.stderr.write("", () => process.stdout.write("", () => process.exit()));
