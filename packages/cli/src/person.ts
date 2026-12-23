import type { Io } from "./commands.js";

/** Whether a person is there to see something and answer: all of it is a terminal, and not in CI. A script or an agent is not asked. */
export const personPresent = (io: Pick<Io, "stdinTty" | "stdoutTty" | "stderrTty" | "env">): boolean =>
  io.stdinTty && io.stdoutTty && io.stderrTty && !io.env.CI?.trim();
