import { expect, test } from "bun:test";
import { helpText, parseCommand } from "./args.js";
import { fixtureCommands } from "./testIo.js";

const [, scanRun] = fixtureCommands();

test("command help shows usage, choices, defaults and what is required", () => {
  const text = helpText(["scan", "run"], fixtureCommands());
  expect(text).toContain("Usage: localfalcon scan run <place-id> [options]");
  expect(text).toMatch(/--keyword <value> +Search term \(required\)/);
  expect(text).toContain("(3, 5; default 3)");
  expect(text).toContain("Uses credits: one per grid point");
  expect(text).toContain("--format <value>");
});

test("a negative number can follow its option", () => {
  const parsed = parseCommand(scanRun, ["scan", "run", "P", "--keyword", "x", "--lng", "-73.98"]);
  expect(parsed.opts.lng).toBe("-73.98");
});

test("an unknown option is named in the message", () => {
  expect(() => parseCommand(scanRun, ["scan", "run", "--nope"])).toThrow("Unknown option '--nope'");
});
