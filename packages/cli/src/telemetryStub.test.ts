import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as stub from "./telemetryStub.js";

test("the stand-ins cover every telemetry name the API client imports", () => {
  const client = readFileSync(new URL("../../../localfalcon.ts", import.meta.url), "utf8");
  const imports = [...client.matchAll(/import \{([^}]+)\} from "\.\/telemetry\/\w+\.js"/g)];
  const names = imports.flatMap((match) => match[1].split(",").map((name) => name.trim().split(" ")[0]));
  expect(names.length).toBeGreaterThan(0);
  for (const name of names) expect(Object.keys(stub)).toContain(name);
});
